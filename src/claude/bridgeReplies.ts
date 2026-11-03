/**
 * Parsers of the bridge's tool results as the mod receives them: each validates an MCP result's
 * shape and throws on anything it does not recognize, so the loop never acts on a malformed reply.
 */

import { parseJsonText } from "../jsonSpans.ts"
import { isPlainRecord } from "../record.ts"
import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_POLL_TOOL,
  BRIDGE_REFUSAL_REASONS,
  BRIDGE_REPLY_TOOL,
  BRIDGE_STATUS_TOOL,
  type BridgeRefusal,
  bridgeRefusal,
  type HostCommandResult,
  type HostPollResult,
  type HostReplyResult,
  type HostRequest,
  isBridgeJson,
  MAX_STATUS_LINE_CHARACTERS,
  pollAnswer,
} from "./bridgeProtocol.ts"

/** The status line host_status answers with, or the refusal that replaced it. */
type HostStatusLine = { readonly ok: true; readonly statusLine: string } | BridgeRefusal

/** Validates one queued request as host_poll delivers it. */
function parseRequest(value: unknown): HostRequest {
  if (!isPlainRecord(value) || typeof value.id !== "string") {
    throw new TypeError("malformed host request")
  }
  if (!isBridgeJson(value.payload)) {
    throw new TypeError("malformed host request")
  }
  return { id: value.id, payload: value.payload }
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
  const envelope = parseBridgeEnvelope(value, BRIDGE_POLL_TOOL)
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  const { success } = envelope
  if (!Array.isArray(success.items) || typeof success.closed !== "boolean") {
    throw new TypeError(`malformed ${BRIDGE_POLL_TOOL} result`)
  }
  if (success.superseded !== undefined && success.superseded !== true) {
    throw new TypeError(`malformed ${BRIDGE_POLL_TOOL} result`)
  }
  const items = success.items.map(parseRequest)
  return pollAnswer(items, success.closed, success.superseded === true)
}

/** Validates host_reply's raw result; throws on any shape it does not recognize. */
function parseHostReplyResult(value: unknown): HostReplyResult {
  const envelope = parseBridgeEnvelope(value, BRIDGE_REPLY_TOOL)
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  const { success } = envelope
  if (typeof success.id !== "string") {
    throw new TypeError(`malformed ${BRIDGE_REPLY_TOOL} result`)
  }
  if (success.status === "acked" || success.status === "already-acked") {
    return { ok: true, id: success.id, status: success.status }
  }
  throw new TypeError(`malformed ${BRIDGE_REPLY_TOOL} result`)
}

/** Validates host_command's raw result; throws on any shape it does not recognize. */
function parseHostCommandResult(value: unknown): HostCommandResult {
  const envelope = parseBridgeEnvelope(value, BRIDGE_COMMAND_TOOL)
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  const { success } = envelope
  if (typeof success.text !== "string") {
    throw new TypeError(`malformed ${BRIDGE_COMMAND_TOOL} result`)
  }
  return { ok: true, text: success.text }
}

/** Validates host_status's raw result down to the status line the mod pins; throws on any other shape. */
function parseHostStatusLine(value: unknown): HostStatusLine {
  const envelope = parseBridgeEnvelope(value, BRIDGE_STATUS_TOOL)
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  const { success } = envelope
  if (
    typeof success.statusLine !== "string" ||
    success.statusLine.length > MAX_STATUS_LINE_CHARACTERS
  ) {
    throw new TypeError(`malformed ${BRIDGE_STATUS_TOOL} result`)
  }
  return { ok: true, statusLine: success.statusLine }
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
  const payload = parseJsonText(first.text)
  if (payload === undefined) {
    throw new TypeError("malformed MCP tool result: its text is not JSON")
  }
  return payload
}

export {
  parseHostCommandResult,
  parseHostPollResult,
  parseHostReplyResult,
  parseHostStatusLine,
  parseToolPayload,
}
