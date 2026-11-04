import { plainCauseText } from "../errorMessage.ts"
import { printableExcerpt } from "../excerpt.ts"
import { ApplyFailure } from "./applyFailure.ts"
import { forgetOldestSettled } from "./bridgePoll.ts"
import type {
  BridgeJson,
  BridgeRefusal,
  BridgeRefusalReason,
  HostPollArguments,
  HostReplyArguments,
  HostReplyResult,
  HostRequest,
} from "./bridgeProtocol.ts"
import { parseHostReplyResult, parseToolPayload } from "./bridgeReplies.ts"
import { PANE_TITLE } from "./paneModel.ts"
import { UnreadableReply } from "./unreadableReply.ts"

/** Applied-but-unacked requests and acked ids, the mod's dedupe state across its loops. */
interface DeliveryState {
  /** The bridge credential the ids below belong to; a different one clears them. */
  token: string | undefined
  /** Effect resolved, reply not yet acked: the payload to re-reply on redelivery. */
  readonly applied: Map<string, { readonly payload: BridgeJson }>
  /** Acked ids, bounded by MAX_SETTLED_IDS, so a redelivery is never re-applied. */
  readonly acked: Set<string>
}

/** A fresh dedupe state with nothing applied or acked. */
function newDeliveryState(): DeliveryState {
  return { token: undefined, applied: new Map(), acked: new Set() }
}

/**
 * Binds the dedupe state to the credential a poll uses. A different credential means a restarted
 * server, whose ids restart too, so the state it cannot match is cleared rather than reused.
 */
function bindDeliveryToken(state: DeliveryState, token: string): void {
  if (state.token !== token) {
    state.applied.clear()
    state.acked.clear()
    state.token = token
  }
}

/**
 * Most characters of an error or refusal the loop's report and transcript lines carry. The rest of the
 * text is omitted, so one long provider or engine error never becomes an unbounded transcript line.
 */
const MAX_REPORTED_ERROR_CHARACTERS = 512

/** `text` made printable and bounded to MAX_REPORTED_ERROR_CHARACTERS, for a report or transcript line. */
function reportedText(text: string): string {
  return printableExcerpt(text, MAX_REPORTED_ERROR_CHARACTERS)
}

/**
 * A host reply or poll the bridge refused. The connection is up when it is thrown, so the cycle reports
 * its message, which names the cause in plain words, rather than a lost connection.
 */
class ReplyRefused extends Error {}

/**
 * The plain-words cause of each refused reply, the only text a refusal puts in the transcript: the
 * bridge's reason code and its message stay out of it.
 */
const REFUSED_CAUSES: Readonly<Record<BridgeRefusalReason, string>> = {
  "invalid-arguments": "the reply was not in a form Claude Code accepts",
  unauthorized: "the connection key is missing or wrong",
  "payload-too-large": "the reply was too large for the connection",
  "unknown-id": "no request is waiting for this reply any more",
  closed: "the connection to Claude Code is closed",
  "lane-full": "Claude Code is busy with other calls",
  "unknown-command": "Claude Code does not know this command",
  "command-failed": "the command did not complete",
  "nothing-to-stop": "there was nothing to stop",
}

/**
 * Applies one request on Claude's surface. A rejection is an ApplyFailure: the connection is up, so
 * the cycle reports the apply failure rather than a lost connection, and nothing is cached.
 */
async function applyOnce(
  ports: ModLoopPorts,
  item: HostRequest,
): Promise<{ readonly payload: BridgeJson }> {
  try {
    return { payload: await ports.apply(item) }
  } catch (error) {
    throw new ApplyFailure(
      `${PANE_TITLE} could not apply a request from Claude Code: ${plainCauseText(error)}`,
      { cause: error },
    )
  }
}

/** Parses one host_reply MCP result; a result of an unknown shape is an UnreadableReply. */
function parseReply(raw: unknown): HostReplyResult {
  try {
    return parseHostReplyResult(parseToolPayload(raw))
  } catch (error) {
    throw new UnreadableReply(
      `${PANE_TITLE} could not read a reply from Claude Code: ${plainCauseText(error)}`,
      { cause: error },
    )
  }
}

/**
 * Applies one request once and acks it only when the server accepts the reply. A refused reply
 * keeps its effect cached for redelivery and is returned for the cycle to fail on.
 */
async function deliver(
  ports: ModLoopPorts,
  state: DeliveryState,
  item: HostRequest,
  token: string,
): Promise<BridgeRefusal | undefined> {
  if (state.acked.has(item.id)) {
    return undefined
  }
  const effect = state.applied.get(item.id) ?? (await applyOnce(ports, item))
  state.applied.set(item.id, effect)
  const reply = parseReply(await ports.reply({ id: item.id, payload: effect.payload, token }))
  if (!reply.ok) {
    return reply
  }
  state.applied.delete(item.id)
  state.acked.add(item.id)
  forgetOldestSettled(state.acked)
  return undefined
}

/** Drops cached effects the poll no longer lists: acked or cancelled, so they are never redelivered. */
function pruneApplied(state: DeliveryState, items: readonly HostRequest[]): void {
  const listed = new Set(items.map((item) => item.id))
  for (const id of state.applied.keys()) {
    if (!listed.has(id)) {
      state.applied.delete(id)
    }
  }
}

/** The bridge calls and the Claude surface the loop drives; each one is injected. */
interface ModLoopPorts {
  /** Resolves with host_poll's MCP tool result; rejects on a transport failure. */
  readonly poll: (args: HostPollArguments) => Promise<unknown>
  /** Resolves with host_reply's MCP tool result; rejects on a transport failure. */
  readonly reply: (args: HostReplyArguments) => Promise<unknown>
  /**
   * Applies one request on Claude's surface; its resolved value becomes the reply payload. A rejection
   * caches nothing, so the request is applied again when the server redelivers it.
   */
  readonly apply: (request: HostRequest) => BridgeJson | Promise<BridgeJson>
  /** Called after each host_poll answer that neither failed nor superseded this loop. */
  readonly pollCompleted: () => void
  /** Resolves after `ms`, or early once `signal` aborts. */
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  /** Reads the bridge credential; rejects while it is unavailable. */
  readonly readToken: () => Promise<string>
  /** Surfaces a loop failure or refusal to the person. */
  readonly report: (message: string) => void
}

export type { DeliveryState, ModLoopPorts }
export {
  bindDeliveryToken,
  deliver,
  MAX_REPORTED_ERROR_CHARACTERS,
  newDeliveryState,
  pruneApplied,
  REFUSED_CAUSES,
  ReplyRefused,
  reportedText,
}
