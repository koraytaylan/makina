/**
 * Pure wire contract between the Claude Code mod and the MCP engine's bridge
 * queue: types, named caps, refusal reasons and argument parsers. Its only
 * import is the pure record guards, so the mod can load it inside Claude's hook loader.
 */

import { isPlainJsonObject } from "../record.ts"

/** Whether a value is a non-empty string of at most `max` characters: the bound every bridge text field names. */
function isBoundedNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max
}

/** Longest a held host_poll waits before returning empty; must stay below HOST_REQUEST_TIMEOUT_MS. */
const BRIDGE_POLL_WAIT_MS = 25_000
/** Unacked items the queue holds; enqueue into a full queue refuses with "queue-full". */
const MAX_QUEUE_LENGTH = 64
/** Items one host_poll returns at most, below the queue bound so one reply stays within MAX_POLL_BYTES. */
const MAX_POLL_ITEMS = MAX_QUEUE_LENGTH
/** UTF-8 byte bound of JSON.stringify(payload), checked on enqueue and on reply. */
const MAX_PAYLOAD_BYTES = 16_384
/**
 * UTF-8 byte bound of one whole host_poll reply. It stays under the MCP result limit Claude Code
 * enforces (about 32 KB of text measured on 2.1.312); a larger result is replaced by an error the
 * mod cannot parse. Items past the bound stay queued for the next poll.
 */
const MAX_POLL_BYTES = 24_576
/** Reserve for the reply envelope around its items, so the items alone never fill MAX_POLL_BYTES. */
const POLL_REPLY_ENVELOPE_BYTES = 256
/** Acked and cancelled ids remembered so a repeated reply is idempotent. */
const MAX_SETTLED_IDS = 256
/** First retry delay after a mod poll error; doubles per consecutive failure, up to RETRY_BACKOFF_CEILING_MS. */
const BRIDGE_RETRY_BACKOFF_MS = 1000
/** Length of the random boot nonce that prefixes every queue id (128 bits as hex). */
const BRIDGE_BOOT_NONCE_BYTES = 16
/** Bridge credential path relative to the plugin root: the engine writes it, the mod reads it. */
const BRIDGE_TOKEN_RELATIVE_PATH = ".makina/bridge-token"

/** Closed set of host request kinds; an unknown kind is refused at enqueue. */
const HOST_REQUEST_KINDS = ["ui.refresh", "report", "notice"] as const
type HostRequestKind = (typeof HOST_REQUEST_KINDS)[number]

/** JSON value that may cross the bridge. */
type BridgeJson =
  | null
  | boolean
  | number
  | string
  | readonly BridgeJson[]
  | { readonly [key: string]: BridgeJson }

/** One queued host request as delivered by host_poll. */
interface HostRequest {
  /** `${bootNonce}-${seq}`; unique per server process lifetime. */
  readonly id: string
  readonly kind: HostRequestKind
  readonly payload: BridgeJson
  readonly enqueuedAt: number
}

/** Refusal reasons the bridge can return with ok:false. */
const BRIDGE_REFUSAL_REASONS = [
  "invalid-arguments",
  "unauthorized",
  "unknown-kind",
  "payload-too-large",
  "queue-full",
  "unknown-id",
  "cancelled",
  "closed",
] as const
type BridgeRefusalReason = (typeof BRIDGE_REFUSAL_REASONS)[number]

/** The ok:false arm every bridge result shares: a reason the caller can classify, and a message. */
interface BridgeRefusal {
  readonly ok: false
  readonly reason: BridgeRefusalReason
  readonly message: string
}

/** Builds one bridge refusal; the only place that spells the ok:false arm. */
function bridgeRefusal(reason: BridgeRefusalReason, message: string): BridgeRefusal {
  return { ok: false, reason, message }
}

/** Arguments of the host_poll MCP tool. */
interface HostPollArguments {
  /** Integer in [0, BRIDGE_POLL_WAIT_MS]; out-of-range values are refused, never clamped. */
  readonly waitMs: number
  /**
   * Identity of the polling mod loop. A poll from a different loopId supersedes the held poll; a poll
   * repeating the held poll's loopId answers at once without holding or superseding it.
   */
  readonly loopId: string
  /** Bridge credential, which the model can also read; the mod's tool.call deny on host_* calls is the gate. */
  readonly token: string
}

/** Result of host_poll. */
type HostPollResult =
  | {
      readonly ok: true
      readonly items: readonly HostRequest[]
      readonly closed: boolean
      readonly superseded?: true
    }
  | BridgeRefusal

/** Arguments of the host_reply MCP tool. */
interface HostReplyArguments {
  readonly id: string
  readonly payload: BridgeJson
  /** Bridge credential, which the model can also read; the mod's tool.call deny on host_* calls is the gate. */
  readonly token: string
}

/** Result of host_reply. */
type HostReplyResult =
  | { readonly ok: true; readonly id: string; readonly status: "acked" | "already-acked" }
  | BridgeRefusal

/** Command registered by the core and held for Phase 4; never silently dropped. */
interface HostCommandEntry {
  readonly name: string
  readonly description: string
}

/** Result of host_status. */
type HostStatusResult =
  | {
      readonly ok: true
      readonly queued: number
      readonly closed: boolean
      readonly commands: readonly HostCommandEntry[]
    }
  | BridgeRefusal

/** Name of the held-poll bridge tool; its calls get their own admission lane. */
const BRIDGE_POLL_TOOL = "host_poll"
/** Name of the reply bridge tool that acks one request by id. */
const BRIDGE_REPLY_TOOL = "host_reply"
/** Name of the status bridge tool that reports the queue and held commands. */
const BRIDGE_STATUS_TOOL = "host_status"
/** Names of the bridge MCP tools, which the model must never call. */
const BRIDGE_TOOL_NAMES = [BRIDGE_POLL_TOOL, BRIDGE_REPLY_TOOL, BRIDGE_STATUS_TOOL] as const
type BridgeToolName = (typeof BRIDGE_TOOL_NAMES)[number]

/** Whether a value names one of the bridge MCP tools. */
function isBridgeToolName(value: unknown): value is BridgeToolName {
  return (BRIDGE_TOOL_NAMES as readonly unknown[]).includes(value)
}

/** Longest loop identity the mod may send; a longer one is refused as invalid-arguments. */
const MAX_LOOP_ID_LENGTH = 128
/** Longest bridge credential accepted; a longer or empty one is refused as unauthorized. */
const MAX_BRIDGE_TOKEN_LENGTH = 256
/** Deepest nesting a bridge payload may have; deeper values are refused, never walked further. */
const MAX_BRIDGE_JSON_DEPTH = 32
/** Shape of a queue id: a boot nonce, a hyphen and a positive decimal sequence. */
const HOST_REQUEST_ID_PATTERN = /^[0-9A-Za-z]{1,64}-[1-9][0-9]{0,15}$/u

/** Whether a value is a queue id the bridge can have issued. */
function isQueueId(value: unknown): value is string {
  return typeof value === "string" && HOST_REQUEST_ID_PATTERN.test(value)
}

/**
 * The ok arm of a poll answer: the items delivered, whether the queue closed, and whether a newer
 * poll superseded this one. `superseded` is set only when true, so the wire shape stays minimal.
 */
function pollAnswer(
  items: readonly HostRequest[],
  closed: boolean,
  superseded = false,
): Extract<HostPollResult, { readonly ok: true }> {
  if (superseded) {
    return { ok: true, items, closed, superseded: true }
  }
  return { ok: true, items, closed }
}

/**
 * Forgets the oldest record of a settled-id collection once it exceeds MAX_SETTLED_IDS. Insertion
 * order is age, so the first key is the oldest; both the mod's acked set and the queue's outcomes use it.
 */
function forgetOldestSettled(settled: {
  readonly size: number
  keys: () => Iterable<string>
  delete: (key: string) => boolean
}): void {
  if (settled.size <= MAX_SETTLED_IDS) {
    return
  }
  const [oldest] = settled.keys()
  if (oldest !== undefined) {
    settled.delete(oldest)
  }
}

/** Whether a JSON value's UTF-8 encoding fits MAX_PAYLOAD_BYTES. */
function isWithinPayloadBound(payload: BridgeJson): boolean {
  return encodedByteLength(payload) <= MAX_PAYLOAD_BYTES
}

/** Whether a value is an integer in [0, BRIDGE_POLL_WAIT_MS]; out-of-range values are refused, never clamped. */
function isValidPollWaitMs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= BRIDGE_POLL_WAIT_MS
  )
}

/** Whether a value is a JSON value that crosses the bridge: plain objects and arrays, finite numbers, bounded depth. */
function isBridgeJson(value: unknown, depth = 0): value is BridgeJson {
  if (depth > MAX_BRIDGE_JSON_DEPTH) {
    return false
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
  }
  if (Array.isArray(value)) {
    // A for-of loop visits holes as undefined; `every` would skip them and admit sparse arrays.
    for (const item of value) {
      if (!isBridgeJson(item, depth + 1)) {
        return false
      }
    }
    return true
  }
  if (!isPlainJsonObject(value)) {
    return false
  }
  return Object.keys(value).every((key) => isBridgeJson(value[key], depth + 1))
}

/** UTF-8 byte length of a value's JSON text. */
function encodedByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

/** Whether a value names a host request kind the closed HOST_REQUEST_KINDS set admits. */
function isHostRequestKind(value: unknown): value is HostRequestKind {
  return (HOST_REQUEST_KINDS as readonly unknown[]).includes(value)
}

export type {
  BridgeJson,
  BridgeRefusal,
  BridgeRefusalReason,
  BridgeToolName,
  HostCommandEntry,
  HostPollArguments,
  HostPollResult,
  HostReplyArguments,
  HostReplyResult,
  HostRequest,
  HostRequestKind,
  HostStatusResult,
}
export {
  BRIDGE_BOOT_NONCE_BYTES,
  BRIDGE_POLL_TOOL,
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_REFUSAL_REASONS,
  BRIDGE_REPLY_TOOL,
  BRIDGE_RETRY_BACKOFF_MS,
  BRIDGE_STATUS_TOOL,
  BRIDGE_TOKEN_RELATIVE_PATH,
  BRIDGE_TOOL_NAMES,
  bridgeRefusal,
  encodedByteLength,
  forgetOldestSettled,
  HOST_REQUEST_ID_PATTERN,
  isBoundedNonEmptyString,
  isBridgeJson,
  isBridgeToolName,
  isHostRequestKind,
  isQueueId,
  isValidPollWaitMs,
  isWithinPayloadBound,
  MAX_BRIDGE_JSON_DEPTH,
  MAX_BRIDGE_TOKEN_LENGTH,
  MAX_LOOP_ID_LENGTH,
  MAX_PAYLOAD_BYTES,
  MAX_POLL_BYTES,
  MAX_POLL_ITEMS,
  MAX_QUEUE_LENGTH,
  MAX_SETTLED_IDS,
  POLL_REPLY_ENVELOPE_BYTES,
  pollAnswer,
}
