/**
 * Parsers of the bridge's tool results as the mod receives them: each validates an MCP result's
 * shape and throws on anything it does not recognize, so the loop never acts on a malformed reply.
 */

import { isPlainRecord } from "../record.ts"
import {
  BRIDGE_REFUSAL_REASONS,
  type BridgeRefusal,
  bridgeRefusal,
  type HostPollResult,
  type HostReplyResult,
  type HostRequest,
  isBridgeJson,
  isHostRequestKind,
} from "./bridgeProtocol.ts"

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
function parseHostPollResult(value: unknown): HostPollResult {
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
function parseHostReplyResult(value: unknown): HostReplyResult {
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
function parseToolPayload(result: unknown): unknown {
  if (!(isPlainRecord(result) && Array.isArray(result.content))) {
    throw new TypeError("malformed MCP tool result")
  }
  const [first] = result.content
  if (!isPlainRecord(first) || first.type !== "text" || typeof first.text !== "string") {
    throw new TypeError("malformed MCP tool result")
  }
  return JSON.parse(first.text)
}

export { parseHostPollResult, parseHostReplyResult, parseToolPayload }
