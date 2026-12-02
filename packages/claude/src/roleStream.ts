/**
 * Parser for one stream-json line of a role's `claude -p` process. It classifies the line and maps
 * its assistant and compaction records to {@link RoleEvent}s; policy (session, permission and tool
 * checks) and turn pairing belong to the process. Any malformed line throws, so the process fails
 * closed rather than skipping a record it cannot read.
 */

import { excerpt } from "@makina/core/excerpt.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { isNonNegativeSafeInteger, isPlainRecord } from "@makina/core/record.ts"
import type { TurnOutcome } from "@makina/core/sessionShapes.ts"
import { emptyTokens, type TokenTotals } from "@makina/core/tokenUsage.ts"
import type { AssistantEvent, RoleEvent, TurnEvent } from "./roleContract.ts"
import {
  failureText,
  isProviderTransportFailure,
  MAX_FAILURE_DIAGNOSTIC_CHARACTERS,
} from "./roleFailure.ts"
import { type JsonRecord, WIRE_REQUEST_ID, WIRE_SESSION_ID } from "./roleSession.ts"

type CompactionEvent = Extract<RoleEvent, { kind: "compaction" }>

/** A `system/init` record: the session's identity and what it may use. */
interface RoleInitLine {
  readonly kind: "init"
  readonly sessionId: string
  readonly cwd: string
  readonly permissionMode: string
  readonly model: string
  readonly tools: readonly string[]
  readonly mcpServers: readonly { readonly name: string; readonly status: string }[]
}

/** A `result` record, which ends the turn whose stdin message it answers. */
type RoleResultLine = Pick<TurnEvent, "outcome" | "error" | "tokens"> & {
  readonly kind: "result"
  readonly sessionId: string
}

/** A `control_response` answering a control_request the engine wrote. */
interface RoleControlLine {
  readonly kind: "control"
  readonly requestId: string
  /** Set when the process refused the request; undefined on success. */
  readonly error: string | undefined
  /** The payload of a successful request, such as the initialize reply. */
  readonly response: JsonRecord
}

interface RoleEventLine {
  readonly kind: "event"
  readonly event: AssistantEvent | CompactionEvent
}

/** Any other record (rate limits, status, user echoes), which the engine keeps nothing from. */
interface RoleIgnoredLine {
  readonly kind: "ignored"
}

type RoleStreamLine =
  | RoleInitLine
  | RoleResultLine
  | RoleControlLine
  | RoleEventLine
  | RoleIgnoredLine

/**
 * Parses one stream line. Throws when the line is not a typed JSON object or a recognised record is
 * malformed; a record type the engine does not use is returned as ignored.
 */
function parseRoleStreamLine(line: string): RoleStreamLine {
  const record = parseJsonText(line)
  if (!isPlainRecord(record) || typeof record.type !== "string") {
    throw new Error("role stream record is not a typed JSON object")
  }
  switch (record.type) {
    case "system":
      return parseSystemRecord(record)
    case "assistant":
      return { kind: "event", event: assistantEvent(record) }
    case "result":
      return resultLine(record)
    case "control_response":
      return controlLine(record)
    default:
      return { kind: "ignored" }
  }
}

function parseSystemRecord(record: JsonRecord): RoleStreamLine {
  switch (record.subtype) {
    case "init":
      return initLine(record)
    case "compact_boundary":
      return { kind: "event", event: compactionEvent(record) }
    default:
      return { kind: "ignored" }
  }
}

function initLine(record: JsonRecord): RoleInitLine {
  const sessionId = requiredString(record, WIRE_SESSION_ID)
  const cwd = requiredString(record, "cwd")
  const permissionMode = requiredString(record, "permissionMode")
  const model = requiredString(record, "model")
  const tools = requiredArray(record, "tools").map((tool) => {
    if (typeof tool !== "string") {
      throw new Error("role init lists a tool that is not a name")
    }
    return tool
  })
  const mcpServers = requiredArray(record, "mcp_servers").map((server) => {
    if (!isPlainRecord(server)) {
      throw new Error("role init lists an MCP server that is not a record")
    }
    return { name: requiredString(server, "name"), status: requiredString(server, "status") }
  })
  return { kind: "init", sessionId, cwd, permissionMode, model, tools, mcpServers }
}

function assistantEvent(record: JsonRecord): AssistantEvent {
  const message = requiredRecord(record, "message")
  const { stop_reason: stopReason } = message
  if (stopReason !== null && typeof stopReason !== "string") {
    throw new Error("role assistant stop_reason is neither a string nor null")
  }
  return {
    kind: "assistant",
    messageId: requiredString(message, "id"),
    text: textOf(message.content),
    model: requiredString(message, "model"),
    stopReason,
    tokens: messageTokens(message),
    ...apiErrorOf(record),
  }
}

/** Named fallback for an API failure whose record names no error. */
const UNNAMED_API_ERROR = "api error"

/**
 * The error of a record Claude wrote for a failed API request, which carries the failure as an assistant message
 * with its text as a model reply. An ordinary reply carries neither field, so it yields no error.
 */
function apiErrorOf(record: JsonRecord): Pick<AssistantEvent, "error" | "transportFailure"> {
  const named = record.error !== undefined && record.error !== null
  if (record.is_api_error_message !== true && !named) {
    return {}
  }
  if (typeof record.error !== "string" || record.error === "") {
    return { error: UNNAMED_API_ERROR }
  }
  const error = excerpt(record.error, MAX_FAILURE_DIAGNOSTIC_CHARACTERS)
  if (isProviderTransportFailure(record)) {
    return { error, transportFailure: true }
  }
  return { error }
}

/** A message's own usage, or none when the record reports no usage. */
function messageTokens(message: JsonRecord): TokenTotals {
  if (message.usage === undefined) {
    return emptyTokens()
  }
  return tokensOf(requiredRecord(message, "usage"))
}

/** Concatenated text blocks; tool-use and other blocks contribute nothing to the text. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) {
    throw new Error("role assistant content is not an array")
  }
  let text = ""
  for (const block of content) {
    if (!isPlainRecord(block)) {
      throw new Error("role assistant content block is not a record")
    }
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text
    }
  }
  return text
}

function compactionEvent(record: JsonRecord): CompactionEvent {
  const metadata = requiredRecord(record, "compact_metadata")
  const { trigger, pre_tokens: preTokens } = metadata
  if (trigger !== "auto" && trigger !== "manual") {
    throw new Error("role compaction trigger is neither auto nor manual")
  }
  if (preTokens !== undefined && !isNonNegativeSafeInteger(preTokens)) {
    throw new Error("role compaction pre_tokens is not a non-negative integer")
  }
  return { kind: "compaction", eventId: requiredString(record, "uuid"), trigger, preTokens }
}

/** The error text a control response carries when its error is not a string. */
const UNSPECIFIED_CONTROL_ERROR = "unspecified error"

function resultLine(record: JsonRecord): RoleResultLine {
  const succeeded = record.subtype === "success" && record.is_error === false
  let outcome: TurnOutcome = "failed"
  let failure: string | undefined
  if (succeeded) {
    outcome = "succeeded"
  } else {
    failure = failureText(record)
  }
  return {
    kind: "result",
    sessionId: requiredString(record, WIRE_SESSION_ID),
    outcome,
    error: failure,
    tokens: tokensOf(requiredRecord(record, "usage")),
  }
}

/**
 * Per-turn usage. Anthropic's output count already includes thinking tokens, so `output` is the
 * remainder after `reasoning`, keeping the five counters a partition of the billed total.
 */
function tokensOf(usage: JsonRecord): TokenTotals {
  const outputTokens = nonNegativeCount(usage, "output_tokens")
  const details = usage.output_tokens_details
  let reasoning = 0
  // Claude reports `null` here on the synthetic record it writes for an API failure, where no
  // thinking tokens were billed, so null means the same as absent.
  if (details !== undefined && details !== null) {
    if (!isPlainRecord(details)) {
      throw new Error("role usage output_tokens_details is not a record")
    }
    reasoning = nonNegativeCount(details, "thinking_tokens")
  }
  if (reasoning > outputTokens) {
    throw new Error("role usage reports more thinking tokens than output tokens")
  }
  return {
    input: nonNegativeCount(usage, "input_tokens"),
    output: outputTokens - reasoning,
    reasoning,
    cacheRead: nonNegativeCount(usage, "cache_read_input_tokens"),
    cacheWrite: nonNegativeCount(usage, "cache_creation_input_tokens"),
  }
}

function controlLine(record: JsonRecord): RoleControlLine {
  const response = requiredRecord(record, "response")
  const requestId = requiredString(response, WIRE_REQUEST_ID)
  if (response.subtype === "success") {
    const payload = response.response ?? {}
    if (!isPlainRecord(payload)) {
      throw new Error("role control response payload is not a record")
    }
    return { kind: "control", requestId, error: undefined, response: payload }
  }
  if (response.subtype === "error") {
    let error = UNSPECIFIED_CONTROL_ERROR
    const { error: reported } = response
    if (typeof reported === "string") {
      error = excerpt(reported, MAX_FAILURE_DIAGNOSTIC_CHARACTERS)
    }
    return { kind: "control", requestId, error, response: {} }
  }
  throw new Error("role control response has an unknown subtype")
}

function nonNegativeCount(fields: JsonRecord, key: string): number {
  const value = fields[key]
  if (!isNonNegativeSafeInteger(value)) {
    throw new Error(`role usage ${key} is not a non-negative integer`)
  }
  return value
}

function requiredRecord(fields: JsonRecord, key: string): JsonRecord {
  const value = fields[key]
  if (!isPlainRecord(value)) {
    throw new Error(`role stream field ${key} is not a record`)
  }
  return value
}

function requiredArray(fields: JsonRecord, key: string): unknown[] {
  const value = fields[key]
  if (!Array.isArray(value)) {
    throw new Error(`role stream field ${key} is not an array`)
  }
  return value
}

function requiredString(fields: JsonRecord, key: string): string {
  const value = fields[key]
  if (typeof value !== "string" || value === "") {
    throw new Error(`role stream field ${key} is not a non-empty string`)
  }
  return value
}

export type { RoleControlLine, RoleInitLine, RoleResultLine, RoleStreamLine }
export { parseRoleStreamLine, UNSPECIFIED_CONTROL_ERROR }
