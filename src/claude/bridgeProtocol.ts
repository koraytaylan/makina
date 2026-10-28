/**
 * Pure wire contract between the Claude Code mod and the MCP engine's bridge
 * queue: types, named caps, refusal reasons and argument parsers. Its only
 * import is the pure record guards, so the mod can load it inside Claude's hook loader.
 */

import { isPlainJsonObject } from "../record.ts"

/** Whether an object's own keys are exactly the expected set. */
function hasExactKeys(input: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(input).length === keys.length && keys.every((key) => Object.hasOwn(input, key))
}

/** Whether a value is a non-empty string of at most `max` characters: the bound every bridge text field names. */
export function isBoundedNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max
}

/** Longest a held host_poll waits before returning empty; must stay below HOST_REQUEST_TIMEOUT_MS. */
export const BRIDGE_POLL_WAIT_MS = 25_000
/** Unacked items the queue holds; enqueue into a full queue refuses with "queue-full". */
export const MAX_QUEUE_LENGTH = 64
/** Items one host_poll returns at most, below the queue bound so one reply stays within MAX_POLL_BYTES. */
export const MAX_POLL_ITEMS = MAX_QUEUE_LENGTH
/** UTF-8 byte bound of JSON.stringify(payload), checked on enqueue and on reply. */
export const MAX_PAYLOAD_BYTES = 16_384
/**
 * UTF-8 byte bound of one whole host_poll reply. It stays under the MCP result limit Claude Code
 * enforces (about 32 KB of text measured on 2.1.312); a larger result is replaced by an error the
 * mod cannot parse. Items past the bound stay queued for the next poll.
 */
export const MAX_POLL_BYTES = 24_576
/** Reserve for the reply envelope around its items, so the items alone never fill MAX_POLL_BYTES. */
export const POLL_REPLY_ENVELOPE_BYTES = 256
/** Acked and cancelled ids remembered so a repeated reply is idempotent. */
export const MAX_SETTLED_IDS = 256
/** First retry delay after a mod poll error; doubles per consecutive failure, up to RETRY_BACKOFF_CEILING_MS. */
export const BRIDGE_RETRY_BACKOFF_MS = 1000
/** Length of the random boot nonce that prefixes every queue id (128 bits as hex). */
export const BRIDGE_BOOT_NONCE_BYTES = 16
/** Bridge credential path relative to the plugin root: the engine writes it, the mod reads it. */
export const BRIDGE_TOKEN_RELATIVE_PATH = ".makina/bridge-token"

/** Closed set of host request kinds; an unknown kind is refused at enqueue. */
const HOST_REQUEST_KINDS = ["ui.refresh", "report", "notice"] as const
export type HostRequestKind = (typeof HOST_REQUEST_KINDS)[number]

/** JSON value that may cross the bridge. */
export type BridgeJson =
  | null
  | boolean
  | number
  | string
  | readonly BridgeJson[]
  | { readonly [key: string]: BridgeJson }

/** One queued host request as delivered by host_poll. */
export interface HostRequest {
  /** `${bootNonce}-${seq}`; unique per server process lifetime. */
  readonly id: string
  readonly kind: HostRequestKind
  readonly payload: BridgeJson
  readonly enqueuedAt: number
}

/** Refusal reasons the bridge can return with ok:false. */
export const BRIDGE_REFUSAL_REASONS = [
  "invalid-arguments",
  "unauthorized",
  "unknown-kind",
  "payload-too-large",
  "queue-full",
  "unknown-id",
  "cancelled",
  "closed",
] as const
export type BridgeRefusalReason = (typeof BRIDGE_REFUSAL_REASONS)[number]

/** The ok:false arm every bridge result shares: a reason the caller can classify, and a message. */
export interface BridgeRefusal {
  readonly ok: false
  readonly reason: BridgeRefusalReason
  readonly message: string
}

/** Builds one bridge refusal; the only place that spells the ok:false arm. */
export function bridgeRefusal(reason: BridgeRefusalReason, message: string): BridgeRefusal {
  return { ok: false, reason, message }
}

/** Arguments of the host_poll MCP tool. */
export interface HostPollArguments {
  /** Integer in [0, BRIDGE_POLL_WAIT_MS]; out-of-range values are refused, never clamped. */
  readonly waitMs: number
  /** Identity of the polling mod loop; a different loopId supersedes the held poll. */
  readonly loopId: string
  /** Bridge credential, which the model can also read; the mod's tool.call deny on host_* calls is the gate. */
  readonly token: string
}

/** Result of host_poll. */
export type HostPollResult =
  | {
      readonly ok: true
      readonly items: readonly HostRequest[]
      readonly closed: boolean
      readonly superseded?: true
    }
  | BridgeRefusal

/** Arguments of the host_reply MCP tool. */
export interface HostReplyArguments {
  readonly id: string
  readonly payload: BridgeJson
  /** Bridge credential, which the model can also read; the mod's tool.call deny on host_* calls is the gate. */
  readonly token: string
}

/** Result of host_reply. */
export type HostReplyResult =
  | { readonly ok: true; readonly id: string; readonly status: "acked" | "already-acked" }
  | BridgeRefusal

/** Command registered by the core and held for Phase 4; never silently dropped. */
export interface HostCommandEntry {
  readonly name: string
  readonly description: string
}

/** Result of host_status. */
export type HostStatusResult =
  | {
      readonly ok: true
      readonly queued: number
      readonly closed: boolean
      readonly commands: readonly HostCommandEntry[]
    }
  | BridgeRefusal

/** Names of the bridge MCP tools, which the model must never call. */
export const BRIDGE_TOOL_NAMES = ["host_poll", "host_reply", "host_status"] as const
export type BridgeToolName = (typeof BRIDGE_TOOL_NAMES)[number]

/** Longest loop identity the mod may send; a longer one is refused as invalid-arguments. */
export const MAX_LOOP_ID_LENGTH = 128
/** Longest bridge credential accepted; a longer or empty one is refused as unauthorized. */
export const MAX_BRIDGE_TOKEN_LENGTH = 256
/** Deepest nesting a bridge payload may have; deeper values are refused, never walked further. */
export const MAX_BRIDGE_JSON_DEPTH = 32
/** Shape of a queue id: a boot nonce, a hyphen and a positive decimal sequence. */
export const HOST_REQUEST_ID_PATTERN = /^[0-9A-Za-z]{1,64}-[1-9][0-9]{0,15}$/u

/** Whether a value is a queue id the bridge can have issued. */
export function isQueueId(value: unknown): value is string {
  return typeof value === "string" && HOST_REQUEST_ID_PATTERN.test(value)
}

/**
 * The ok arm of a poll answer: the items delivered, whether the queue closed, and whether a newer
 * poll superseded this one. `superseded` is set only when true, so the wire shape stays minimal.
 */
export function pollAnswer(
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
export function forgetOldestSettled(settled: {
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
export function isWithinPayloadBound(payload: BridgeJson): boolean {
  return payloadByteLength(payload) <= MAX_PAYLOAD_BYTES
}

/** Whether a value is an integer in [0, BRIDGE_POLL_WAIT_MS]; out-of-range values are refused, never clamped. */
export function isValidPollWaitMs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= BRIDGE_POLL_WAIT_MS
  )
}

/** Whether a value is a JSON value that crosses the bridge: plain objects and arrays, finite numbers, bounded depth. */
export function isBridgeJson(value: unknown, depth = 0): value is BridgeJson {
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

/** Parses untrusted host_poll arguments; returns a refusal instead of throwing. */
export function parseHostPollArguments(
  input: unknown,
): HostPollArguments | { readonly refusal: BridgeRefusalReason } {
  if (!(isPlainJsonObject(input) && hasExactKeys(input, ["waitMs", "loopId", "token"]))) {
    return { refusal: "invalid-arguments" }
  }
  const { waitMs, loopId, token } = input
  if (!isValidPollWaitMs(waitMs)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isBoundedNonEmptyString(loopId, MAX_LOOP_ID_LENGTH)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isBoundedNonEmptyString(token, MAX_BRIDGE_TOKEN_LENGTH)) {
    return { refusal: "unauthorized" }
  }
  return { waitMs, loopId, token }
}

/** Parses untrusted host_reply arguments; returns a refusal instead of throwing. */
export function parseHostReplyArguments(
  input: unknown,
): HostReplyArguments | { readonly refusal: BridgeRefusalReason } {
  if (!(isPlainJsonObject(input) && hasExactKeys(input, ["id", "payload", "token"]))) {
    return { refusal: "invalid-arguments" }
  }
  const { id, payload, token } = input
  if (!isQueueId(id)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isBridgeJson(payload)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isBoundedNonEmptyString(token, MAX_BRIDGE_TOKEN_LENGTH)) {
    return { refusal: "unauthorized" }
  }
  return { id, payload, token }
}

/** UTF-8 byte length of a JSON payload, the quantity MAX_PAYLOAD_BYTES bounds. */
export function payloadByteLength(payload: BridgeJson): number {
  return encodedByteLength(payload)
}

/** UTF-8 byte length of a value's JSON text. */
export function encodedByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

/** Whether a value names a host request kind the closed HOST_REQUEST_KINDS set admits. */
export function isHostRequestKind(value: unknown): value is HostRequestKind {
  return (HOST_REQUEST_KINDS as readonly unknown[]).includes(value)
}
