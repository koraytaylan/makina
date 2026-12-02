/**
 * The mod's relay of role turns: each role agent's turn end goes to the engine in parts through host_role_event, read
 * from the agent's transcript rather than the event, whose text is not byte-exact. What the relay needs to remember
 * is kept here, in the registry, since a reload starts the module over.
 */

import { isRoleAgentType } from "../../claude-guard/hooks/guardSupport.ts"
import { doublingBackoffMs } from "../../core/src/backoff.ts"
import { errorMessage, plainCauseText } from "../../core/src/errorMessage.ts"
import { excerpt } from "../../core/src/excerpt.ts"
import {
  CACHE_CREATION_INPUT_TOKENS_KEY,
  CACHE_READ_INPUT_TOKENS_KEY,
  INPUT_TOKENS_KEY,
  OUTPUT_TOKENS_KEY,
} from "../../core/src/externalKeys.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import { forEachSequentially, REPEAT, repeatSequentially } from "../../core/src/sequential.ts"
import { BRIDGE_RETRY_BACKOFF_MS, BRIDGE_ROLE_EVENT_TOOL } from "./bridgeProtocol.ts"
import { parseHostRoleEventResult, parseToolPayload } from "./bridgeReplies.ts"
import type { ModMessage, ModTurnComplete } from "./modRoleTypes.js"
import { callBridgeTool, logDebug, readBridgeToken, sleepFor, toastText } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { HANDBACK_TOOL } from "./roleWire.ts"
import { MAX_ROLE_REASON_CHARACTERS } from "./roleWireAnswers.ts"
import {
  MAX_ROLE_REPLY_UNITS,
  type RoleTurnEnd,
  type RoleTurnUsage,
  type RoleWireEvent,
  replyParts,
} from "./roleWireEvents.ts"

/** Registry name of what the mod remembers about its role agents across a reload. */
const ROLE_MEMORY_REGISTRY_NAME = "claudeModRoles"

/** Turn ends held at once for a spawn that has not answered yet; past it the oldest is dropped. */
const MAX_EARLY_TURN_ENDS = 64

/** Attempts at posting one role event before the turn is left for the engine's own check of the agent. */
const ROLE_EVENT_ATTEMPTS = 5

/** Agent transcripts the mod remembers at once; past it the oldest is forgotten. */
const MAX_AGENT_TRANSCRIPTS = 256

/** The file ending of a session's transcript; its agents' transcripts lie under the same name without it. */
const TRANSCRIPT_SUFFIX = ".jsonl"

/** One role turn's end, as the host told it. */
type HeardTurn = Pick<ModTurnComplete, "turnId" | "reason" | "usage"> & {
  readonly agentId: string
}

/** What the mod holds about its roles: all of it is registry state, since a reload starts the module over. */
interface RoleMemory {
  /** How many sends need the role types offered right now. */
  offers: number
  /** How many spawns have not answered yet; a turn end meanwhile may be theirs. */
  spawning: number
  /** The admission of the turn each agent runs. */
  readonly admissions: Map<string, string>
  /** Turn ends heard before their spawn answered. */
  readonly early: Map<string, HeardTurn>
  /** Each agent's transcript, heard when it started. */
  readonly transcripts: Map<string, string>
}

/** The shared role memory. */
function roleMemory(): RoleMemory {
  return reloadSafeRegistry(
    ROLE_MEMORY_REGISTRY_NAME,
    (): RoleMemory => ({
      offers: 0,
      spawning: 0,
      admissions: new Map(),
      early: new Map(),
      transcripts: new Map(),
    }),
  )
}

/**
 * Remembers where a starting agent's transcript will be: beside the session's own, under its name. A failed turn
 * raises no event that says so, and only that file tells a provider's answer from a lost connection.
 */
function rememberAgentTranscript(agentId: string, sessionTranscript: string): void {
  if (!sessionTranscript.endsWith(TRANSCRIPT_SUFFIX)) {
    return
  }
  const { transcripts } = roleMemory()
  const base = sessionTranscript.slice(0, -TRANSCRIPT_SUFFIX.length)
  transcripts.set(agentId, `${base}/subagents/agent-${agentId}${TRANSCRIPT_SUFFIX}`)
  const [oldest] = transcripts.keys()
  if (transcripts.size > MAX_AGENT_TRANSCRIPTS && oldest !== undefined) {
    transcripts.delete(oldest)
  }
}

/**
 * The reply of an agent's turn, byte for byte: the report of a hand-back when the turn's last message made one, as an
 * auto-mode session's agents do with no text of their own, and that message's text otherwise. A refused hand-back is
 * no report.
 */
function replyOfMessages(messages: readonly ModMessage[]): string {
  const last = messages.findLast((message) => message.role === "assistant")
  const handback = last?.toolUses.findLast(
    (use) => use.tool === HANDBACK_TOOL && use.isError !== true,
  )
  const report = handback?.input.message
  if (typeof report === "string") {
    return report
  }
  return last?.text ?? ""
}

/** The reply of an agent's turn, or why it could not be read. */
async function readReply(
  $: ModHookContext,
  agentId: string,
): Promise<{ readonly text: string; readonly unread: string | null }> {
  try {
    const messages = await $.session.messages({ agentId })
    if ("deny" in messages) {
      return { text: "", unread: excerpt(messages.deny, MAX_ROLE_REASON_CHARACTERS) }
    }
    return { text: replyOfMessages(messages), unread: null }
  } catch (error) {
    return { text: "", unread: excerpt(errorMessage(error), MAX_ROLE_REASON_CHARACTERS) }
  }
}

/** A turn's usage in the wire's words, or null when none counted. */
function wireUsage(usage: ModTurnComplete["usage"]): RoleTurnUsage | null {
  if (usage === undefined) {
    return null
  }
  return {
    input: usage[INPUT_TOKENS_KEY],
    output: usage[OUTPUT_TOKENS_KEY],
    cacheRead: usage[CACHE_READ_INPUT_TOKENS_KEY],
    cacheWrite: usage[CACHE_CREATION_INPUT_TOKENS_KEY],
    model: usage.model,
  }
}

/**
 * Posts one role event, retrying a failed post with a doubling delay while the session lives, since a turn end the
 * engine never hears costs it a wait. An event the engine refused as invalid will not change, so it is not retried.
 */
function postRoleEvent(
  $: ModHookContext,
  event: RoleWireEvent,
  signal: AbortSignal,
): Promise<void> {
  let attempts = 0
  return repeatSequentially(async () => {
    attempts += 1
    try {
      const token = await readBridgeToken($)
      const raw = await callBridgeTool($, BRIDGE_ROLE_EVENT_TOOL, { event, token })
      const result = parseHostRoleEventResult(parseToolPayload(raw))
      if (result.ok || result.reason === "invalid-arguments") {
        return
      }
      throw new Error(result.message)
    } catch (error) {
      if (attempts === ROLE_EVENT_ATTEMPTS || signal.aborted) {
        throw error
      }
    }
    $.ui.toast(toastText(`Role event relay retrying (${attempts}/${ROLE_EVENT_ATTEMPTS}).`))
    await sleepFor($, doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, attempts), signal)
    return REPEAT
  })
}

/** The transcript of a turn an API error ended, or null for any other turn. */
function failedTurnTranscript(turn: HeardTurn): string | null {
  if (turn.reason !== "error") {
    return null
  }
  return roleMemory().transcripts.get(turn.agentId) ?? null
}

/** Sends a turn's reply and end to the engine, parts first. A reply over the bound sends no part: the engine refuses it. */
async function relayTurn(
  $: ModHookContext,
  turn: HeardTurn,
  admissionId: string | null,
  signal: AbortSignal,
): Promise<void> {
  let reply: Awaited<ReturnType<typeof readReply>> = { text: "", unread: null }
  if (admissionId !== null) {
    reply = await readReply($, turn.agentId)
  }
  if (admissionId !== null && reply.text.length <= MAX_ROLE_REPLY_UNITS) {
    const parts = replyParts(reply.text)
    await forEachSequentially([...parts.entries()], ([index, text]) =>
      postRoleEvent($, { kind: "part", admissionId, index, total: parts.length, text }, signal),
    )
  }
  const end: RoleTurnEnd = {
    kind: "end",
    admissionId,
    agentId: turn.agentId,
    turnId: turn.turnId,
    reason: turn.reason,
    units: reply.text.length,
    usage: wireUsage(turn.usage),
    unread: reply.unread,
    transcript: failedTurnTranscript(turn),
  }
  await postRoleEvent($, end, signal)
}

/** Relays a turn no admission opened, if a role ran it: the engine records it, and any other agent's is no concern. */
async function relayForeignTurn(
  $: ModHookContext,
  turn: HeardTurn,
  signal: AbortSignal,
): Promise<void> {
  const agents = await $.agent.list()
  if (agents.some((agent) => agent.id === turn.agentId && isRoleAgentType(agent.type))) {
    await relayTurn($, turn, null, signal)
  }
}

/** Runs a relay detached from the hook that heard the turn; a failure leaves the turn to the engine's own check. */
function relayDetached($: ModHookContext, agentId: string, relay: Promise<void>): void {
  ignoreRejection(
    relay.catch((error: unknown) => {
      logDebug(
        $,
        `the turn of role agent ${agentId} did not reach the engine: ${plainCauseText(error)}`,
      )
    }),
  )
}

/** Sends a heard turn on its way: to its admission, held for a spawn still answering, or as a foreign turn. */
function dispatchTurn($: ModHookContext, turn: HeardTurn, signal: AbortSignal): void {
  const memory = roleMemory()
  const admissionId = memory.admissions.get(turn.agentId)
  if (admissionId !== undefined) {
    memory.admissions.delete(turn.agentId)
    relayDetached($, turn.agentId, relayTurn($, turn, admissionId, signal))
    return
  }
  if (memory.spawning > 0) {
    memory.early.set(turn.agentId, turn)
    const [oldest] = memory.early.keys()
    if (memory.early.size > MAX_EARLY_TURN_ENDS && oldest !== undefined) {
      memory.early.delete(oldest)
    }
    return
  }
  relayDetached($, turn.agentId, relayForeignTurn($, turn, signal))
}

/** Once no spawn is answering, every held turn end has the admission it will ever get. */
function settleEarlyTurnEnds($: ModHookContext, signal: AbortSignal): void {
  const memory = roleMemory()
  if (memory.spawning > 0) {
    return
  }
  const held = [...memory.early.values()]
  memory.early.clear()
  for (const turn of held) {
    dispatchTurn($, turn, signal)
  }
}

export type { HeardTurn }
export {
  dispatchTurn,
  MAX_AGENT_TRANSCRIPTS,
  MAX_EARLY_TURN_ENDS,
  ROLE_EVENT_ATTEMPTS,
  ROLE_MEMORY_REGISTRY_NAME,
  rememberAgentTranscript,
  replyOfMessages,
  roleMemory,
  settleEarlyTurnEnds,
}
