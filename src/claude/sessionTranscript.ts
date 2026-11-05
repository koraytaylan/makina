/**
 * Reads a role session's transcript: its turns, assistant messages, usage and stop reasons, over the processes that served it.
 */

import { PROVIDER_TRANSPORT_ERROR_TYPE } from "../sessionFailure.ts"
import type { TranscriptMessage } from "../sessionShapes.ts"
import { totalTokens } from "../tokenUsage.ts"
import type { RoleEvent, RoleProcess, TurnEvent } from "./roleContract.ts"
import type { RoleSession, TurnAdmission } from "./sessionState.ts"

/** Suffix of the usage-only assistant message a turn without a reply carries its tokens on. */
const USAGE_MESSAGE_SUFFIX = ":usage"

type AssistantEvent = Extract<RoleEvent, { kind: "assistant" }>

/** Maps the process's stop reason onto the finish reasons the core reads; an absent reason stays absent. */
function finishOf(stopReason: string | null): string | undefined {
  switch (stopReason) {
    case null:
      return undefined
    case "end_turn":
    case "stop_sequence":
      return "stop"
    case "max_tokens":
      return "length"
    case "tool_use":
      return "tool-calls"
    case "refusal":
      return "content-filter"
    default:
      return "unknown"
  }
}

/** An assistant message; an API failure finishes as an error that carries its message, not with its stop reason. */
function assistantMessage(event: AssistantEvent): TranscriptMessage {
  const base = {
    type: "assistant" as const,
    id: event.messageId,
    text: event.text,
    model: event.model,
  }
  if (event.error === undefined) {
    return { ...base, finish: finishOf(event.stopReason) }
  }
  return { ...base, finish: "error", error: event.error }
}

/** What a turn's idle record carries: a turn that failed on a lost provider connection says so in the host error type the core classifies. */
function turnError(turn: TurnEvent, lastAssistant: AssistantEvent | undefined): unknown {
  if (turn.outcome === "failed" && lastAssistant?.transportFailure === true) {
    return { type: PROVIDER_TRANSPORT_ERROR_TYPE, message: turn.error }
  }
  return turn.error
}

/**
 * The transcript messages of one admission's events. A turn's tokens are carried once, on its last
 * assistant message, or on a usage-only assistant message when the turn produced none.
 */
function segmentMessages(admissionId: string, events: readonly RoleEvent[]): TranscriptMessage[] {
  const messages: TranscriptMessage[] = []
  let lastAssistant: AssistantEvent | undefined
  for (const event of events) {
    if (event.kind === "assistant") {
      lastAssistant = event
      messages.push(assistantMessage(event))
    } else if (event.kind === "compaction") {
      messages.push({ type: "compaction", id: event.eventId, status: "completed" })
    } else if (event.kind === "turn") {
      if (event.admissionId !== admissionId) {
        throw new Error(
          `role turn ${event.admissionId} was reported inside the events of admission ${admissionId}`,
        )
      }
      attachTurnUsage(messages, admissionId, event)
      messages.push({
        type: "idle",
        id: admissionId,
        outcome: event.outcome,
        error: turnError(event, lastAssistant),
      })
    }
  }
  return messages
}

function attachTurnUsage(
  messages: TranscriptMessage[],
  admissionId: string,
  turn: TurnEvent,
): void {
  if (totalTokens(turn.tokens) === 0) {
    return
  }
  const last = messages.findLastIndex((message) => message.type === "assistant")
  const target = messages[last]
  if (last !== -1 && target?.type === "assistant") {
    messages[last] = { ...target, tokens: turn.tokens }
    return
  }
  messages.push({
    type: "assistant",
    id: `${admissionId}${USAGE_MESSAGE_SUFFIX}`,
    text: "",
    finish: "error",
    error: turn.error,
    tokens: turn.tokens,
  })
}

/**
 * The one exit predicate every liveness judgement shares: a process whose exit is signalled counts as exited
 * while its stdout still drains, before its exit event is recorded, so a turn lost in that window is never
 * judged running and an interrupt or prompt never reaches a process that already refuses.
 */
export function hasExited(process: RoleProcess): boolean {
  return process.exiting()
}

/** Every process the role has launched, oldest first; restarts keep their predecessors' events. */
export function processesOf(role: RoleSession): readonly RoleProcess[] {
  return role.roles?.handles(role.sessionId) ?? []
}

export function allEvents(role: RoleSession): RoleEvent[] {
  return processesOf(role).flatMap((process) => [...process.events()])
}

export function turnEventOf(
  events: readonly RoleEvent[],
  admissionId: string,
): TurnEvent | undefined {
  return events.find(
    (event): event is TurnEvent => event.kind === "turn" && event.admissionId === admissionId,
  )
}

/** The last admission's turn with the live process running it; undefined when the role is idle or its process is gone. */
export function runningTurn(
  role: RoleSession,
): { readonly admission: TurnAdmission; readonly process: RoleProcess } | undefined {
  const admission = role.admissions.at(-1)
  if (admission === undefined || hasExited(admission.process)) {
    return undefined
  }
  if (turnEventOf(allEvents(role), admission.id) !== undefined) {
    return undefined
  }
  return { admission, process: admission.process }
}

/** The role's transcript: each admission's user message followed by its events, in admission order. */
export function roleTranscript(role: RoleSession): TranscriptMessage[] {
  const events = allEvents(role)
  return role.admissions.flatMap((admission, index) => {
    const end = role.admissions[index + 1]?.start ?? events.length
    const user: TranscriptMessage = { type: "user", id: admission.id, text: admission.text }
    return [user, ...segmentMessages(admission.id, events.slice(admission.start, end))]
  })
}
