/**
 * Parsers of the bridge's tool results as the mod receives them: each validates an MCP result's
 * shape and throws on anything it does not recognize, so the loop never acts on a malformed reply.
 */

import { parseJsonText } from "../jsonSpans.ts"
import { isPlainRecord } from "../record.ts"
import { isBridgeJson } from "./bridgeGuards.ts"
import { pollAnswer } from "./bridgePoll.ts"
import {
  BRIDGE_INSTANCE_PATTERN,
  BRIDGE_REFUSAL_REASONS,
  type BridgeRefusal,
  bridgeRefusal,
  type HostCommandResult,
  type HostPollResult,
  type HostReplyResult,
  type HostRequest,
  MAX_STATUS_LINE_CHARACTERS,
} from "./bridgeProtocol.ts"

/**
 * What host_status answers: the status line (undefined when there is no run to show), the reason
 * the engine could not read the run's state, or the refusal that replaced both.
 */
type HostStatusLine =
  | { readonly ok: true; readonly statusLine: string | undefined }
  | { readonly ok: true; readonly unavailable: string }
  | BridgeRefusal

/** What an unreadable result says in the transcript; the person never sees the tool name it came from. */
const MALFORMED_REPLY_TEXT = "a result in an unexpected shape"

/** Validates one queued request as host_poll delivers it. */
function parseRequest(value: unknown): HostRequest {
  if (!isPlainRecord(value) || typeof value.id !== "string") {
    throw new TypeError("a request in an unexpected shape")
  }
  if (!isBridgeJson(value.payload)) {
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

/** Validates host_poll's raw result; throws on any shape it does not recognize. */
function parseHostPollResult(value: unknown): HostPollResult {
  const envelope = parseBridgeEnvelope(value)
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  const { success } = envelope
  if (!Array.isArray(success.items) || typeof success.closed !== "boolean") {
    throw new TypeError(MALFORMED_REPLY_TEXT)
  }
  if (success.superseded !== undefined && success.superseded !== true) {
    throw new TypeError(MALFORMED_REPLY_TEXT)
  }
  const items = success.items.map(parseRequest)
  return pollAnswer(items, success.closed, success.superseded === true)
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

/**
 * Validates host_hello's raw result down to the engine instance, which names a file the mod reads, so anything but
 * the exact instance shape throws rather than reach a path.
 */
function parseHostHelloInstance(value: unknown): string {
  const envelope = parseBridgeEnvelope(value)
  if ("refusal" in envelope) {
    throw new TypeError(envelope.refusal.message)
  }
  const { instance } = envelope.success
  if (typeof instance !== "string" || !BRIDGE_INSTANCE_PATTERN.test(instance)) {
    throw new TypeError(MALFORMED_REPLY_TEXT)
  }
  return instance
}

/**
 * Whether a raw result is the bridge's unauthorized refusal, read without throwing: the mod's credential then belongs
 * to another engine instance, so its cached instance is dropped.
 */
function isUnauthorizedPayload(value: unknown): boolean {
  return isPlainRecord(value) && value.ok === false && value.reason === "unauthorized"
}

/** Whether a host_status field is a string within the status line bound. */
function isStatusText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_STATUS_LINE_CHARACTERS
}

/**
 * Validates host_status's raw result down to the status line the mod pins, or the unavailable text
 * that comes with no line; throws on any other shape, including a line and an unavailable text
 * together.
 */
function parseHostStatusLine(value: unknown): HostStatusLine {
  const envelope = parseBridgeEnvelope(value)
  if ("refusal" in envelope) {
    return envelope.refusal
  }
  const { success } = envelope
  if (success.statusLine === null && success.unavailable === undefined) {
    return { ok: true, statusLine: undefined }
  }
  if (success.statusLine === null && isStatusText(success.unavailable)) {
    return { ok: true, unavailable: success.unavailable }
  }
  if (isStatusText(success.statusLine) && success.unavailable === undefined) {
    return { ok: true, statusLine: success.statusLine }
  }
  throw new TypeError(MALFORMED_REPLY_TEXT)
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
  isUnauthorizedPayload,
  parseHostCommandResult,
  parseHostFactsResult,
  parseHostHelloInstance,
  parseHostPollResult,
  parseHostReplyResult,
  parseHostStatusLine,
  parseToolPayload,
}
