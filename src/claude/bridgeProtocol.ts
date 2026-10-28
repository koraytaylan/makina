/**
 * Pure wire contract between the Claude Code mod and the MCP engine's bridge
 * queue: types, named caps, refusal reasons and argument parsers. This module
 * has no imports so the mod can load it inside Claude's hook loader.
 */

/** Longest a held host_poll waits before returning empty; must stay below HOST_REQUEST_TIMEOUT_MS. */
export const BRIDGE_POLL_WAIT_MS = 25_000
/** Unacked items the queue holds; enqueue into a full queue refuses with "queue-full". */
export const MAX_QUEUE_LENGTH = 64
/** Items one host_poll returns at most; equal to the queue bound so every unacked item fits. */
export const MAX_POLL_ITEMS = MAX_QUEUE_LENGTH
/** UTF-8 byte bound of JSON.stringify(payload), checked on enqueue and on reply. */
export const MAX_PAYLOAD_BYTES = 16_384
/** Acked and cancelled ids remembered so a repeated reply is idempotent. */
export const MAX_SETTLED_IDS = 256
/** First retry delay after a mod poll error; doubles per consecutive failure. */
export const BRIDGE_RETRY_BACKOFF_MS = 1000
/** Ceiling of the mod's poll-error backoff. */
export const BRIDGE_RETRY_BACKOFF_MAX_MS = 30_000
/** Length of the random boot nonce that prefixes every queue id (128 bits as hex). */
export const BRIDGE_BOOT_NONCE_BYTES = 16

/** Closed set of host request kinds; an unknown kind is refused at enqueue. */
export const HOST_REQUEST_KINDS = ["ui.refresh", "report", "notice"] as const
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

/** Arguments of the host_poll MCP tool. */
export interface HostPollArguments {
  /** Integer in [0, BRIDGE_POLL_WAIT_MS]; out-of-range values are refused, never clamped. */
  readonly waitMs: number
  /** Identity of the polling mod loop; a different loopId supersedes the held poll. */
  readonly loopId: string
  /** Bridge credential held only by the mod. */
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
  | { readonly ok: false; readonly reason: BridgeRefusalReason; readonly message: string }

/** Arguments of the host_reply MCP tool. */
export interface HostReplyArguments {
  readonly id: string
  readonly payload: BridgeJson
  /** Bridge credential held only by the mod. */
  readonly token: string
}

/** Result of host_reply. */
export type HostReplyResult =
  | { readonly ok: true; readonly id: string; readonly status: "acked" | "already-acked" }
  | { readonly ok: false; readonly reason: BridgeRefusalReason; readonly message: string }

/** Arguments of the host_status MCP tool. */
export interface HostStatusArguments {
  readonly token: string
}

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
  | { readonly ok: false; readonly reason: BridgeRefusalReason; readonly message: string }

/** Names of the bridge MCP tools, which the model must never call. */
export const BRIDGE_TOOL_NAMES = ["host_poll", "host_reply", "host_status"] as const
export type BridgeToolName = (typeof BRIDGE_TOOL_NAMES)[number]

/** Parses untrusted host_poll arguments; returns a refusal instead of throwing. */
export function parseHostPollArguments(
  _input: unknown,
): HostPollArguments | { readonly refusal: BridgeRefusalReason } {
  throw new Error("not implemented")
}

/** Parses untrusted host_reply arguments; returns a refusal instead of throwing. */
export function parseHostReplyArguments(
  _input: unknown,
): HostReplyArguments | { readonly refusal: BridgeRefusalReason } {
  throw new Error("not implemented")
}

/** UTF-8 byte length of a JSON payload, the quantity MAX_PAYLOAD_BYTES bounds. */
export function payloadByteLength(_payload: BridgeJson): number {
  throw new Error("not implemented")
}
