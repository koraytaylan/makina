/**
 * What the engine keeps of a role agent's turns, and how a turn's end becomes the transcript the core reads: the
 * role's own record of what it was asked and what came back, since the host's transcript is the host's. Each failure
 * is told from structured fields: why the turn ended, whether this engine asked for it, and the pinned model.
 */

import { readdir } from "node:fs/promises"
import { basename, join } from "node:path"
import { ROLE_COMPACTIONS_DIRECTORY } from "@makina/claude-guard/hooks/guardSupport.ts"
import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import {
  CACHE_CREATION_INPUT_TOKENS_KEY,
  CACHE_READ_INPUT_TOKENS_KEY,
  INPUT_TOKENS_KEY,
  OUTPUT_TOKENS_KEY,
} from "@makina/core/externalKeys.ts"
import { readBoundedStateFile } from "@makina/core/fsBoundedRead.ts"
import { unlessMissing } from "@makina/core/fsPath.ts"
import { journalTranscript } from "@makina/core/journal.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { isNonNegativeSafeInteger, isPlainRecord } from "@makina/core/record.ts"
import { mapSequentially } from "@makina/core/sequential.ts"
import { PROVIDER_TRANSPORT_ERROR_TYPE } from "@makina/core/sessionFailure.ts"
import { SessionLostError } from "@makina/core/sessionLostError.ts"
import type { TranscriptMessage, TurnOutcome } from "@makina/core/sessionShapes.ts"
import { emptyTokens, type TokenTotals, totalTokens } from "@makina/core/tokenUsage.ts"
import { lostProviderConnection } from "./roleAgentFailure.ts"
import type { RoleTurn } from "./roleChannel.ts"
import type { ClaudePin } from "./roleContract.ts"
import type { RoleTurnUsage } from "./roleWireEvents.ts"
import { modelMatches } from "./sessionModel.ts"

/** Suffix of the id of the assistant row a turn's reply fills. */
const REPLY_MESSAGE_SUFFIX = ":reply"
/** Byte bound on one compaction record, which holds a few counts. */
const MAX_COMPACTION_RECORD_BYTES = 4096
/** The reply a failed turn with no text of its own reports. */
const NO_FAILURE_TEXT = "an API error ended the role's turn"

/** The tokens one compaction spent, under the id its record gives it. */
interface AgentCompaction {
  readonly id: string
  readonly tokens: TokenTotals
}

/** What a settled turn came to. */
interface AgentTurnEnd {
  readonly outcome: TurnOutcome
  readonly text: string
  readonly error: unknown
  readonly model: string | undefined
  readonly tokens: TokenTotals
  readonly compactions: readonly AgentCompaction[]
}

/** One admitted turn of a role agent. */
interface AgentTurn {
  readonly id: string
  readonly text: string
  /** How the turn ended, once it did. */
  end: AgentTurnEnd | undefined
  /** Set when the agent ended with no word of its turn. */
  lost: SessionLostError | undefined
  /** Whether the last look at the agent's list found it no longer running. */
  endSeen: boolean
  /** Settles once `end` or `lost` is set. */
  readonly settled: PromiseWithResolvers<void>
}

/** What the engine holds about a role running as an agent. */
interface AgentRole {
  readonly stateDir: string
  /** The host's id of the role's agent, once it is spawned. */
  agentId: string | undefined
  /** The file holding the role's agent type, which the mod registers again before each spawn or send. */
  readonly specFile: string
  /** The credential that names the role on its engine calls. */
  readonly credential: string
  readonly turns: AgentTurn[]
  /** The compaction records already reported. */
  readonly compactions: Set<string>
  /** Set while this engine is stopping the agent, so its aborted turn counts as interrupted, not lost. */
  stopAsked: boolean
  /** Turns the agent ran that no admission opened: a person typing into its view. */
  foreignTurns: number
}

/** A turn admitted to its agent, not settled. */
function newAgentTurn(id: string, text: string): AgentTurn {
  return {
    id,
    text,
    end: undefined,
    lost: undefined,
    endSeen: false,
    settled: Promise.withResolvers<void>(),
  }
}

/** Whether a turn has not come to an end. */
function isOpenTurn(turn: AgentTurn): boolean {
  return turn.end === undefined && turn.lost === undefined
}

/** The role's last turn while it runs. */
function runningAgentTurn(agent: AgentRole | undefined): AgentTurn | undefined {
  const turn = agent?.turns.at(-1)
  if (turn === undefined || !isOpenTurn(turn)) {
    return undefined
  }
  return turn
}

/** Settles a turn with how it ended. */
function endTurn(turn: AgentTurn, end: AgentTurnEnd): void {
  turn.end = end
  turn.settled.resolve()
}

/** Settles a turn the agent will never report. */
function loseTurn(turn: AgentTurn, reason: string): void {
  turn.lost = new SessionLostError(reason)
  turn.settled.resolve()
}

/** A failed end of a turn. */
function failedEnd(error: unknown): AgentTurnEnd {
  return {
    outcome: "failed",
    text: "",
    error,
    model: undefined,
    tokens: emptyTokens(),
    compactions: [],
  }
}

/** A turn's usage in the core's words. */
function tokensOf(usage: RoleTurnUsage | null): TokenTotals {
  if (usage === null) {
    return emptyTokens()
  }
  const { input, output, cacheRead, cacheWrite } = usage
  return { ...emptyTokens(), input, output, cacheRead, cacheWrite }
}

/** The tokens a compaction record reports, none when it reports no usage this can read. */
function compactionTokens(text: string): TokenTotals {
  const record = parseJsonText(text)
  if (!(isPlainRecord(record) && isPlainRecord(record.usage))) {
    return emptyTokens()
  }
  const { usage } = record
  const count = (key: string): number => {
    const value = usage[key]
    if (isNonNegativeSafeInteger(value)) {
      return value
    }
    return 0
  }
  return {
    ...emptyTokens(),
    input: count(INPUT_TOKENS_KEY),
    output: count(OUTPUT_TOKENS_KEY),
    cacheRead: count(CACHE_READ_INPUT_TOKENS_KEY),
    cacheWrite: count(CACHE_CREATION_INPUT_TOKENS_KEY),
  }
}

/** The compactions the guard recorded for a role since its last turn; a record that cannot be read costs its count. */
async function freshCompactions(agent: AgentRole): Promise<AgentCompaction[]> {
  const directory = join(agent.stateDir, ROLE_COMPACTIONS_DIRECTORY)
  const names = await unlessMissing(readdir(directory), [])
  const fresh = names.filter((name) => !agent.compactions.has(name)).toSorted()
  return mapSequentially(fresh, async (name) => {
    agent.compactions.add(name)
    const text = await readBoundedStateFile(join(directory, name), MAX_COMPACTION_RECORD_BYTES)
    return { id: `compaction-${name}`, tokens: compactionTokens(text ?? "") }
  })
}

/** The failure of a turn an API error ended: a lost connection, by the transcript's word, or the host's own text. */
async function apiFailure(turn: RoleTurn): Promise<unknown> {
  const message = turn.text || NO_FAILURE_TEXT
  if (turn.transcript === null) {
    return message
  }
  try {
    if (await lostProviderConnection(turn.transcript)) {
      return { type: PROVIDER_TRANSPORT_ERROR_TYPE, message }
    }
  } catch (error) {
    appendDiagnostic(
      `the failure of role agent ${turn.agentId} could not be read: ${errorMessage(error)}`,
    )
  }
  return message
}

/** How a turn that reached its end came to it, before any cost is added. */
async function outcomeOfTurn(
  turn: RoleTurn,
  pin: ClaudePin,
): Promise<Pick<AgentTurnEnd, "outcome" | "text" | "error">> {
  const failed = (error: unknown) => ({ outcome: "failed" as const, text: "", error })
  if (turn.reason === "error") {
    return failed(await apiFailure(turn))
  }
  if (turn.failure !== undefined) {
    return failed(`the reply of a role turn could not be read: ${turn.failure}`)
  }
  if (turn.reason === "refusal") {
    return failed(turn.text || "the model refused the role's turn")
  }
  const answered = turn.usage?.model
  if (answered !== undefined && !modelMatches(answered, pin.model)) {
    return failed(`a role pinned to ${pin.model} was answered by ${answered}`)
  }
  return { outcome: "succeeded", text: turn.text, error: undefined }
}

/**
 * Settles `open` with what `heard` reports. An abort this engine asked for is an interrupted turn; any other, by a
 * person or the host, is a lost session, which spends only the recovery budget and starts the stage afresh.
 */
async function settleHeardTurn(
  agent: AgentRole,
  open: AgentTurn,
  heard: RoleTurn,
  pin: ClaudePin,
): Promise<void> {
  if (heard.transcript !== null) {
    // A role's state directory is named by its session.
    await journalTranscript(basename(agent.stateDir), heard.transcript)
  }
  const compactions = await freshCompactions(agent)
  if (heard.reason === "aborted" && !agent.stopAsked) {
    loseTurn(open, "a role agent was stopped by something other than this engine")
    return
  }
  const model = heard.usage?.model
  const tokens = tokensOf(heard.usage)
  if (heard.reason === "aborted") {
    endTurn(open, {
      outcome: "interrupted",
      text: "",
      error: undefined,
      model,
      tokens,
      compactions,
    })
    return
  }
  endTurn(open, { ...(await outcomeOfTurn(heard, pin)), model, tokens, compactions })
}

/** The assistant row of a turn that ended: its reply, or the failure in its place, with the turn's cost. */
function replyMessage(turn: AgentTurn, end: AgentTurnEnd): TranscriptMessage {
  const row = { type: "assistant" as const, id: `${turn.id}${REPLY_MESSAGE_SUFFIX}` }
  const tokens = totalTokens(end.tokens) > 0 && { tokens: end.tokens }
  if (end.outcome === "succeeded") {
    return { ...row, text: end.text, model: end.model, finish: "stop", ...tokens }
  }
  return { ...row, text: "", finish: "error", error: end.error, ...tokens }
}

/** The rows of one turn: its prompt, then, once it ended, its compactions, its reply and its outcome. */
function turnMessages(turn: AgentTurn): TranscriptMessage[] {
  const user: TranscriptMessage = { type: "user", id: turn.id, text: turn.text }
  const { end } = turn
  if (end === undefined) {
    return [user]
  }
  const compactions = end.compactions.map(
    ({ id, tokens }): TranscriptMessage => ({
      type: "compaction",
      id,
      status: "completed",
      tokens,
    }),
  )
  const { outcome, error } = end
  return [
    user,
    ...compactions,
    replyMessage(turn, end),
    { type: "idle", id: turn.id, outcome, error },
  ]
}

/** The role's transcript, turn by turn. */
function agentTranscript(agent: AgentRole | undefined): TranscriptMessage[] {
  return agent?.turns.flatMap(turnMessages) ?? []
}

export type { AgentRole, AgentTurn, AgentTurnEnd }
export {
  agentTranscript,
  endTurn,
  failedEnd,
  isOpenTurn,
  loseTurn,
  newAgentTurn,
  runningAgentTurn,
  settleHeardTurn,
}
