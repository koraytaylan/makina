/**
 * Parsers of what the engine server answers the mod: each validates a result's shape and throws on
 * anything it does not recognize, so the mod never acts on a malformed answer.
 */

import { parseJsonText } from "../../core/src/jsonSpans.ts"
import { isPlainRecord } from "../../core/src/record.ts"
import { isBoundedNonEmptyString, isBridgeJson, isQueueId } from "./bridgeGuards.ts"
import {
  BRIDGE_REFUSAL_REASONS,
  type BridgeRefusal,
  bridgeRefusal,
  type HostCommandResult,
  type HostHelloResult,
  type HostReplyResult,
  type HostRequest,
  type HostRoleEventResult,
  MAX_ENGINE_PATH_CHARACTERS,
} from "./bridgeProtocol.ts"

/** What an unreadable result says in the transcript; the person never sees the tool name it came from. */
const MALFORMED_REPLY_TEXT = "a result in an unexpected shape"

/** Validates one request the engine server pushed, as one line of the attach process's output holds it. */
function parsePushedRequest(line: string): HostRequest {
  const value = parseJsonText(line)
  if (!(isPlainRecord(value) && isQueueId(value.id) && isBridgeJson(value.payload))) {
    throw new TypeError("a request in an unexpected shape")
  }
  return { id: value.id, payload: value.payload }
}

/** Validates the ok:false arm of a bridge result. */
function parseRefusal(value: Record<string, unknown>): BridgeRefusal {
  const reason = BRIDGE_REFUSAL_REASONS.find((candidate) => candidate === value.reason)
  if (reason === undefined || typeof value.message !== "string") {
    throw new TypeError("a refusal in an unexpected shape")
  }
  return bridgeRefusal(reason, value.message)
}

/**
 * Checks the envelope every bridge result shares: an object whose ok is boolean. An ok:false
 * arm is returned as a refusal; an ok:true arm is handed back for the tool's own checks.
 */
function parseBridgeEnvelope(
  value: unknown,
): { readonly refusal: BridgeRefusal } | { readonly success: Record<string, unknown> } {
  if (!isPlainRecord(value) || typeof value.ok !== "boolean") {
    throw new TypeError(MALFORMED_REPLY_TEXT)
  }
  if (!value.ok) {
    return { refusal: parseRefusal(value) }
  }
  return { success: value }
}

/** Validates host_reply's raw result; throws on any shape it does not recognize. */
function parseHostReplyResult(value: unknown): HostReplyResult {
  const envelope = parseBridgeEnvelope(value)
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  const { success } = envelope
  if (typeof success.id !== "string") {
    throw new TypeError(MALFORMED_REPLY_TEXT)
  }
  if (success.status === "acked" || success.status === "already-acked") {
    return { ok: true, id: success.id, status: success.status }
  }
  throw new TypeError(MALFORMED_REPLY_TEXT)
}

/** Validates host_facts' raw result; throws on any shape it does not recognize. */
function parseHostFactsResult(value: unknown): { readonly ok: true } | BridgeRefusal {
  const envelope = parseBridgeEnvelope(value)
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  if (typeof envelope.success.changed !== "boolean") {
    throw new TypeError(MALFORMED_REPLY_TEXT)
  }
  return { ok: true }
}

/** Validates host_role_event's raw result; throws on any shape it does not recognize. */
function parseHostRoleEventResult(value: unknown): HostRoleEventResult {
  const envelope = parseBridgeEnvelope(value)
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  return { ok: true }
}

/** Validates host_command's raw result; throws on any shape it does not recognize. */
function parseHostCommandResult(value: unknown): HostCommandResult {
  const envelope = parseBridgeEnvelope(value)
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  const { success } = envelope
  if (typeof success.text !== "string") {
    throw new TypeError(MALFORMED_REPLY_TEXT)
  }
  return { ok: true, text: success.text }
}

/** Whether a value is an absolute path short enough to be one host_hello answers. */
function isEnginePath(value: unknown): value is string {
  return isBoundedNonEmptyString(value, MAX_ENGINE_PATH_CHARACTERS) && value.startsWith("/")
}

/**
 * Validates host_hello's raw result down to the two paths it answers. The mod reads one and sends
 * requests over the other, so anything but two absolute paths throws rather than reach either.
 */
function parseHostHelloResult(value: unknown): HostHelloResult {
  const envelope = parseBridgeEnvelope(value)
  if ("refusal" in envelope) {
    throw new TypeError(envelope.refusal.message)
  }
  const { socket, credential } = envelope.success
  if (!(isEnginePath(socket) && isEnginePath(credential))) {
    throw new TypeError(MALFORMED_REPLY_TEXT)
  }
  return { ok: true, socket, credential }
}

/** Extracts the JSON payload from an MCP tool result's first text content block. */
function parseToolPayload(result: unknown): unknown {
  if (!(isPlainRecord(result) && Array.isArray(result.content))) {
    throw new TypeError(MALFORMED_REPLY_TEXT)
  }
  const [first] = result.content
  if (!isPlainRecord(first) || first.type !== "text" || typeof first.text !== "string") {
    throw new TypeError(MALFORMED_REPLY_TEXT)
  }
  const payload = parseJsonText(first.text)
  if (payload === undefined) {
    throw new TypeError("a result whose text is not JSON")
  }
  return payload
}

export {
  parseHostCommandResult,
  parseHostFactsResult,
  parseHostHelloResult,
  parseHostReplyResult,
  parseHostRoleEventResult,
  parsePushedRequest,
  parseToolPayload,
}
