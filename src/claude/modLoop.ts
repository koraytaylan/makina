/**
 * The mod's host_poll/host_reply loop. Every Claude call arrives through
 * ModLoopPorts, so the loop runs unchanged in the hooks sandbox and under test.
 *
 * Delivery is at-least-once: the server keeps a request queued until its
 * host_reply arrives, so a request is applied once and acked only after its
 * effect resolves; a redelivery re-acks the cached payload instead of applying
 * the effect again. Queue ids are unique per server process, so the dedupe state is
 * scoped to one bridge credential. The dedupe state is injected by the caller, so
 * successive loops of one mod instance share it. The loop ends when the queue closes, a
 * newer loop supersedes it, or its signal aborts.
 */

import { doublingBackoffMs } from "../backoff.ts"
import { errorMessage } from "../errorMessage.ts"
import { printableExcerpt } from "../excerpt.ts"
import { findSequentially, REPEAT, repeatSequentially } from "../sequential.ts"
import {
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_RETRY_BACKOFF_MS,
  type BridgeJson,
  type BridgeRefusal,
  type BridgeRefusalReason,
  forgetOldestSettled,
  type HostPollArguments,
  type HostPollResult,
  type HostReplyArguments,
  type HostReplyResult,
  type HostRequest,
} from "./bridgeProtocol.ts"
import { parseHostPollResult, parseHostReplyResult, parseToolPayload } from "./bridgeReplies.ts"
import { PANE_TITLE } from "./paneModel.ts"

/** Delay before the next poll after `failures` consecutive failures, capped. */
function retryDelayMs(failures: number): number {
  return doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, failures)
}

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

/** Mutable per-loop state: the credential once read, and the delivery dedupe state. */
interface LoopSession {
  token: string | undefined
  readonly delivery: DeliveryState
}

/** Consecutive unparseable host_poll replies the loop retries before it stops; the same backlog returns each time. */
const MAX_MALFORMED_POLL_REPLIES = 3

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
 * A host_poll reply the mod cannot parse, such as Claude Code's error text for an over-limit
 * result. Its backlog returns unchanged, so only a bounded run of them is retried.
 */
class MalformedPollReply extends Error {}

/**
 * A host reply or poll the bridge refused. The connection is up when it is thrown, so the cycle reports
 * its message, which names the cause in plain words, rather than a lost connection.
 */
class ReplyRefused extends Error {}

/**
 * A request the mod could not apply on Claude's surface, or an answered host_reply it could not read.
 * Both happen after the connection is up, so the cycle reports them as what they are.
 */
class ApplyFailure extends Error {}
class UnreadableReply extends Error {}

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

/** Parses one host_poll MCP result; any shape or JSON failure is a MalformedPollReply. */
function parsePollReply(raw: unknown): HostPollResult {
  try {
    return parseHostPollResult(parseToolPayload(raw))
  } catch (error) {
    throw new MalformedPollReply(errorMessage(error), { cause: error })
  }
}

/** One poll and the deliveries it carries; undefined means keep polling. */
async function pollCycle(
  options: ModLoopOptions,
  session: LoopSession,
): Promise<ModLoopExit | undefined> {
  const { loopId, ports } = options
  const token = session.token ?? (await ports.readToken())
  session.token = token
  bindDeliveryToken(options.delivery, token)
  const polled = parsePollReply(await ports.poll({ waitMs: BRIDGE_POLL_WAIT_MS, loopId, token }))
  if (!polled.ok) {
    if (polled.reason === "closed") {
      return "closed"
    }
    if (polled.reason === "unauthorized") {
      // The credential changed under this loop; the next cycle reads the file again.
      session.token = undefined
    }
    throw new ReplyRefused(
      `Claude Code refused the connection check: ${REFUSED_CAUSES[polled.reason]}`,
    )
  }
  if (polled.superseded) {
    return "superseded"
  }
  options.ports.pollCompleted()
  if (polled.closed) {
    return "closed"
  }
  pruneApplied(session.delivery, polled.items)
  return deliverFrom(options, session, polled.items, token)
}

/**
 * Delivers the items in order, stopping early once the loop is aborted. A refused reply fails the
 * cycle, so the retry backoff applies before the next poll redelivers it; an unauthorized one also
 * clears the credential, so that poll reads the credential file again.
 */
async function deliverFrom(
  options: ModLoopOptions,
  session: LoopSession,
  items: readonly HostRequest[],
  token: string,
): Promise<ModLoopExit | undefined> {
  const refusal = await findSequentially<HostRequest, ModLoopExit | BridgeRefusal>(
    items,
    async (item) => {
      if (options.signal.aborted) {
        return "aborted"
      }
      return await deliver(options.ports, session.delivery, item, token)
    },
  )
  if (refusal === undefined || typeof refusal === "string") {
    return refusal
  }
  if (refusal.reason === "unauthorized") {
    session.token = undefined
  }
  throw new ReplyRefused(
    `a reply to ${PANE_TITLE} was not accepted: ${REFUSED_CAUSES[refusal.reason]}`,
  )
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
      `${PANE_TITLE} could not apply a request from Claude Code: ${reportedText(errorMessage(error))}`,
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
      `${PANE_TITLE} could not read a reply from Claude Code: ${reportedText(errorMessage(error))}`,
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

/** Identity and wiring of one loop. */
interface ModLoopOptions {
  /** Identity of this loop; host_poll supersedes any other loop that holds a poll. */
  readonly loopId: string
  readonly ports: ModLoopPorts
  /** Aborted by unload; the loop exits after its current poll or apply settles. */
  readonly signal: AbortSignal
  /** Dedupe state shared with the mod's other loops. */
  readonly delivery: DeliveryState
}

/** Why runModLoop returned. */
type ModLoopExit = "closed" | "superseded" | "aborted" | "malformed"

/**
 * Runs the poll loop until it closes, is superseded or aborts. Each cycle is one
 * repeatSequentially attempt, so no promise chain grows with the number of polls;
 * consecutive failures lengthen the sleep before the next poll.
 */
function runModLoop(options: ModLoopOptions): Promise<ModLoopExit> {
  const session: LoopSession = {
    token: undefined,
    delivery: options.delivery,
  }
  const failures: FailureCount = { consecutive: 0, malformed: 0, reported: undefined }
  return repeatSequentially<ModLoopExit>(async () => {
    if (options.signal.aborted) {
      return "aborted"
    }
    try {
      const exit = await pollCycle(options, session)
      failures.consecutive = 0
      failures.malformed = 0
      failures.reported = undefined
      return exit ?? REPEAT
    } catch (error) {
      return recoverFromFailure(options, failures, error)
    }
  })
}

/**
 * Failed cycles since the last successful cycle: all failures, and the malformed replies among them. `reported`
 * is the last failure line written, so a repeat of it within one run of failures is not written again.
 */
interface FailureCount {
  consecutive: number
  malformed: number
  reported: string | undefined
}

/** Writes a failure line unless it repeats the previous line of the same run of failures. */
function reportFailure(options: ModLoopOptions, failures: FailureCount, text: string): void {
  if (text === failures.reported) {
    return
  }
  failures.reported = text
  options.ports.report(text)
}

/**
 * Handles one failed cycle: a failure once the session has ended is the teardown and ends the loop,
 * an unreadable reply ends it at its cap, and any other failure sleeps before the next poll.
 */
async function recoverFromFailure(
  options: ModLoopOptions,
  failures: FailureCount,
  error: unknown,
): Promise<ModLoopExit | typeof REPEAT> {
  if (options.signal.aborted) {
    return "aborted"
  }
  if (error instanceof MalformedPollReply) {
    failures.malformed += 1
    if (failures.malformed === MAX_MALFORMED_POLL_REPLIES) {
      options.ports.report(
        `Claude Code sent unreadable results too many times in a row: ${reportedText(errorMessage(error))}; reload the plugin to reconnect`,
      )
      return "malformed"
    }
  }
  failures.consecutive += 1
  const delay = retryDelayMs(failures.consecutive)
  if (
    error instanceof ReplyRefused ||
    error instanceof ApplyFailure ||
    error instanceof UnreadableReply
  ) {
    // The poll answered, so the connection is up; only the failed item waits for its backoff.
    reportFailure(options, failures, errorMessage(error))
  } else if (error instanceof MalformedPollReply) {
    // An answered poll whose body could not be read also means the connection is up.
    reportFailure(
      options,
      failures,
      `Claude Code sent a connection result that could not be read: ${reportedText(errorMessage(error))}`,
    )
  } else {
    reportFailure(
      options,
      failures,
      `lost the connection to Claude Code and is reconnecting in ${delay} ms: ${reportedText(errorMessage(error))}`,
    )
  }
  await options.ports.sleep(delay, options.signal)
  return REPEAT
}

export type { ModLoopExit, ModLoopPorts }
export { MAX_REPORTED_ERROR_CHARACTERS, newDeliveryState, REFUSED_CAUSES, reportedText, runModLoop }
