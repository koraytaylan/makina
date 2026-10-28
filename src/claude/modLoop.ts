/**
 * The mod's host_poll/host_reply loop. Every Claude call arrives through
 * ModLoopPorts, so the loop runs unchanged in the hooks sandbox and under test.
 *
 * Delivery is at-least-once: the server keeps a request queued until its
 * host_reply arrives, so a request is applied once and acked only after its
 * effect resolves; a redelivery re-acks the cached payload instead of applying
 * the effect again. The loop ends when the queue closes, a newer loop
 * supersedes it, or its signal aborts.
 */

import { doublingBackoffMs } from "../backoff.ts"
import { errorMessage } from "../errorMessage.ts"
import { isPlainRecord } from "../record.ts"
import { findSequentially, REPEAT, repeatSequentially } from "../sequential.ts"
import {
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_REFUSAL_REASONS,
  BRIDGE_RETRY_BACKOFF_MS,
  type BridgeJson,
  type BridgeRefusal,
  bridgeRefusal,
  forgetOldestSettled,
  type HostPollArguments,
  type HostPollResult,
  type HostReplyArguments,
  type HostReplyResult,
  type HostRequest,
  isBridgeJson,
  isHostRequestKind,
} from "./bridgeProtocol.ts"

/** Delay before the next poll after `failures` consecutive failures, capped. */
function retryDelayMs(failures: number): number {
  return doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, failures)
}

/** Applied-but-unacked requests and acked ids, the mod's dedupe state for one loop. */
interface DeliveryState {
  /** Effect resolved, reply not yet acked: the payload to re-reply on redelivery. */
  readonly applied: Map<string, { readonly payload: BridgeJson }>
  /** Acked ids, bounded by MAX_SETTLED_IDS, so a redelivery is never re-applied. */
  readonly acked: Set<string>
}

/** Mutable per-loop state: the credential once read, and the delivery dedupe state. */
interface LoopSession {
  token: string | undefined
  readonly delivery: DeliveryState
}

/** Consecutive unparseable host_poll replies the loop retries before it stops; the same backlog returns each time. */
const MAX_MALFORMED_POLL_REPLIES = 3

/**
 * A host_poll reply the mod cannot parse, such as Claude Code's error text for an over-limit
 * result. Its backlog returns unchanged, so only a bounded run of them is retried.
 */
class MalformedPollReply extends Error {}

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
  const polled = parsePollReply(await ports.poll({ waitMs: BRIDGE_POLL_WAIT_MS, loopId, token }))
  if (!polled.ok) {
    if (polled.reason === "closed") {
      return "closed"
    }
    if (polled.reason === "unauthorized") {
      // The credential changed under this loop; the next cycle reads the file again.
      session.token = undefined
    }
    throw new Error(`host_poll refused (${polled.reason}): ${polled.message}`)
  }
  if (polled.superseded) {
    return "superseded"
  }
  if (polled.closed) {
    return "closed"
  }
  pruneApplied(session.delivery, polled.items)
  return deliverFrom(options, session, polled.items, token)
}

/** Why a batch of deliveries stopped before its last item: the loop ended, or the credential was refused. */
type DeliveryStop = ModLoopExit | "credential-refused"

/** Delivers the items in order, stopping early once the loop is aborted or the credential is refused. */
async function deliverFrom(
  options: ModLoopOptions,
  session: LoopSession,
  items: readonly HostRequest[],
  token: string,
): Promise<ModLoopExit | undefined> {
  const stop = await findSequentially<HostRequest, DeliveryStop>(items, async (item) => {
    if (options.signal.aborted) {
      return "aborted"
    }
    if (await deliver(options.ports, session.delivery, item, token)) {
      return
    }
    return "credential-refused"
  })
  if (stop === "credential-refused") {
    // The next poll reads the credential again, so the rest of this batch waits for it.
    session.token = undefined
    return undefined
  }
  return stop
}

/**
 * Applies one request once and acks it only when the server accepts the reply. A refused reply
 * keeps its effect cached for redelivery; an unauthorized refusal reports that the credential
 * must be read again and resolves false.
 */
async function deliver(
  ports: ModLoopPorts,
  state: DeliveryState,
  item: HostRequest,
  token: string,
): Promise<boolean> {
  if (state.acked.has(item.id)) {
    return true
  }
  const effect = state.applied.get(item.id) ?? { payload: ports.apply(item) }
  state.applied.set(item.id, effect)
  const reply = parseHostReplyResult(
    parseToolPayload(await ports.reply({ id: item.id, payload: effect.payload, token })),
  )
  if (reply.ok) {
    state.applied.delete(item.id)
    state.acked.add(item.id)
    forgetOldestSettled(state.acked)
    return true
  }
  ports.report(`host_reply refused for ${item.id} (${reply.reason}): ${reply.message}`)
  return reply.reason !== "unauthorized"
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

/** Validates one queued request as host_poll delivers it. */
function parseRequest(value: unknown): HostRequest {
  if (!isPlainRecord(value) || typeof value.id !== "string") {
    throw new TypeError("malformed host request")
  }
  const { kind } = value
  if (
    !isHostRequestKind(kind) ||
    typeof value.enqueuedAt !== "number" ||
    !isBridgeJson(value.payload)
  ) {
    throw new TypeError("malformed host request")
  }
  return { id: value.id, kind, payload: value.payload, enqueuedAt: value.enqueuedAt }
}

/** Validates the ok:false arm of a bridge result. */
function parseRefusal(value: Record<string, unknown>): BridgeRefusal {
  const reason = BRIDGE_REFUSAL_REASONS.find((candidate) => candidate === value.reason)
  if (reason === undefined || typeof value.message !== "string") {
    throw new TypeError("malformed bridge refusal")
  }
  return bridgeRefusal(reason, value.message)
}

/** The bridge calls and the Claude surface the loop drives; each one is injected. */
export interface ModLoopPorts {
  /** Resolves with host_poll's MCP tool result; rejects on a transport failure. */
  readonly poll: (args: HostPollArguments) => Promise<unknown>
  /** Resolves with host_reply's MCP tool result; rejects on a transport failure. */
  readonly reply: (args: HostReplyArguments) => Promise<unknown>
  /** Applies one request on Claude's surface; its return value becomes the reply payload. */
  readonly apply: (request: HostRequest) => BridgeJson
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
}

/** Why runModLoop returned. */
export type ModLoopExit = "closed" | "superseded" | "aborted" | "malformed"

/**
 * Runs the poll loop until it closes, is superseded or aborts. Each cycle is one
 * repeatSequentially attempt, so no promise chain grows with the number of polls;
 * consecutive failures lengthen the sleep before the next poll.
 */
export function runModLoop(options: ModLoopOptions): Promise<ModLoopExit> {
  const session: LoopSession = {
    token: undefined,
    delivery: { applied: new Map(), acked: new Set() },
  }
  let failures = 0
  let malformed = 0
  return repeatSequentially<ModLoopExit>(async () => {
    if (options.signal.aborted) {
      return "aborted"
    }
    try {
      const exit = await pollCycle(options, session)
      failures = 0
      malformed = 0
      if (exit !== undefined) {
        return exit
      }
    } catch (error) {
      if (error instanceof MalformedPollReply) {
        malformed += 1
        if (malformed === MAX_MALFORMED_POLL_REPLIES) {
          options.ports.report(
            `host_poll reply is unreadable (${errorMessage(error)}); reload the plugin to restart the bridge`,
          )
          return "malformed"
        }
      }
      failures += 1
      const delay = retryDelayMs(failures)
      options.ports.report(`bridge loop retrying in ${delay} ms: ${errorMessage(error)}`)
      await options.ports.sleep(delay, options.signal)
    }
    return REPEAT
  })
}

/**
 * Checks the envelope every bridge result shares: an object whose ok is boolean. An ok:false
 * arm is returned as a refusal; an ok:true arm is handed back for the tool's own checks.
 */
function parseBridgeEnvelope(
  value: unknown,
  tool: string,
): { readonly refusal: BridgeRefusal } | { readonly success: Record<string, unknown> } {
  if (!isPlainRecord(value) || typeof value.ok !== "boolean") {
    throw new TypeError(`malformed ${tool} result`)
  }
  if (!value.ok) {
    return { refusal: parseRefusal(value) }
  }
  return { success: value }
}

/** Validates host_poll's raw result; throws on any shape it does not recognize. */
export function parseHostPollResult(value: unknown): HostPollResult {
  const envelope = parseBridgeEnvelope(value, "host_poll")
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  const { success } = envelope
  if (!Array.isArray(success.items) || typeof success.closed !== "boolean") {
    throw new TypeError("malformed host_poll result")
  }
  if (success.superseded !== undefined && success.superseded !== true) {
    throw new TypeError("malformed host_poll result")
  }
  const items = success.items.map(parseRequest)
  if (success.superseded === true) {
    return { ok: true, items, closed: success.closed, superseded: true }
  }
  return { ok: true, items, closed: success.closed }
}

/** Validates host_reply's raw result; throws on any shape it does not recognize. */
export function parseHostReplyResult(value: unknown): HostReplyResult {
  const envelope = parseBridgeEnvelope(value, "host_reply")
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  const { success } = envelope
  if (typeof success.id !== "string") {
    throw new TypeError("malformed host_reply result")
  }
  if (success.status === "acked" || success.status === "already-acked") {
    return { ok: true, id: success.id, status: success.status }
  }
  throw new TypeError("malformed host_reply result")
}

/** Extracts the JSON payload from an MCP tool result's first text content block. */
export function parseToolPayload(result: unknown): unknown {
  if (!(isPlainRecord(result) && Array.isArray(result.content))) {
    throw new TypeError("malformed MCP tool result")
  }
  const [first] = result.content
  if (!isPlainRecord(first) || first.type !== "text" || typeof first.text !== "string") {
    throw new TypeError("malformed MCP tool result")
  }
  return JSON.parse(first.text)
}
