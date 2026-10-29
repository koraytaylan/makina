/**
 * Parser for one stream-json line of a role's `claude -p` process. It classifies the line and maps
 * its assistant and compaction records to {@link RoleEvent}s; policy (session, permission and tool
 * checks) and turn pairing belong to the process. Any malformed line throws, so the process fails
 * closed rather than skipping a record it cannot read.
 */

import { isNonNegativeSafeInteger, isPlainRecord } from "../record.ts"
import type { TurnOutcome } from "../sessionShapes.ts"
import { emptyTokens, type TokenTotals } from "../tokenUsage.ts"
import type { RoleEvent } from "./roleContract.ts"

type AssistantEvent = Extract<RoleEvent, { kind: "assistant" }>
type CompactionEvent = Extract<RoleEvent, { kind: "compaction" }>
type RecordFields = Record<string, unknown>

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
interface RoleResultLine {
  readonly kind: "result"
  readonly sessionId: string
  readonly outcome: TurnOutcome
  readonly error: string | undefined
  readonly tokens: TokenTotals
}

/** A `control_response` answering a control_request the engine wrote. */
interface RoleControlLine {
  readonly kind: "control"
  readonly requestId: string
  /** Set when the process refused the request; undefined on success. */
  readonly error: string | undefined
  /** The payload of a successful request, such as the initialize reply. */
  readonly response: RecordFields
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

/** Parses one stream line; throws on anything that is not a recognised, well-typed record. */
function parseRoleStreamLine(line: string): RoleStreamLine {
  const record: unknown = JSON.parse(line)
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

function parseSystemRecord(record: RecordFields): RoleStreamLine {
  switch (record.subtype) {
    case "init":
      return initLine(record)
    case "compact_boundary":
      return { kind: "event", event: compactionEvent(record) }
    default:
      return { kind: "ignored" }
  }
}

function initLine(record: RecordFields): RoleInitLine {
  const sessionId = requiredString(record, "session_id")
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

function assistantEvent(record: RecordFields): AssistantEvent {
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
  }
}

/** A message's own usage, or none when the record reports no usage. */
function messageTokens(message: RecordFields): TokenTotals {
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

function compactionEvent(record: RecordFields): CompactionEvent {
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

function resultLine(record: RecordFields): RoleResultLine {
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
    sessionId: requiredString(record, "session_id"),
    outcome,
    error: failure,
    tokens: tokensOf(requiredRecord(record, "usage")),
  }
}

function failureText(record: RecordFields): string {
  if (typeof record.result === "string" && record.result !== "") {
    return record.result
  }
  if (typeof record.subtype === "string") {
    return record.subtype
  }
  return "error"
}

/**
 * Per-turn usage. Anthropic's output count already includes thinking tokens, so `output` is the
 * remainder after `reasoning`, keeping the five counters a partition of the billed total.
 */
function tokensOf(usage: RecordFields): TokenTotals {
  const outputTokens = counter(usage, "output_tokens")
  const details = usage.output_tokens_details
  if (details !== undefined && !isPlainRecord(details)) {
    throw new Error("role usage output_tokens_details is not a record")
  }
  let reasoning = 0
  if (details !== undefined) {
    reasoning = counter(details, "thinking_tokens")
  }
  if (reasoning > outputTokens) {
    throw new Error("role usage reports more thinking tokens than output tokens")
  }
  return {
    input: counter(usage, "input_tokens"),
    output: outputTokens - reasoning,
    reasoning,
    cacheRead: counter(usage, "cache_read_input_tokens"),
    cacheWrite: counter(usage, "cache_creation_input_tokens"),
  }
}

function controlLine(record: RecordFields): RoleControlLine {
  const response = requiredRecord(record, "response")
  const requestId = requiredString(response, "request_id")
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
      error = reported
    }
    return { kind: "control", requestId, error, response: {} }
  }
  throw new Error("role control response has an unknown subtype")
}

function counter(fields: RecordFields, key: string): number {
  const value = fields[key]
  if (!isNonNegativeSafeInteger(value)) {
    throw new Error(`role usage ${key} is not a non-negative integer`)
  }
  return value
}

function requiredRecord(fields: RecordFields, key: string): RecordFields {
  const value = fields[key]
  if (!isPlainRecord(value)) {
    throw new Error(`role stream field ${key} is not a record`)
  }
  return value
}

function requiredArray(fields: RecordFields, key: string): unknown[] {
  const value = fields[key]
  if (!Array.isArray(value)) {
    throw new Error(`role stream field ${key} is not an array`)
  }
  return value
}

function requiredString(fields: RecordFields, key: string): string {
  const value = fields[key]
  if (typeof value !== "string" || value === "") {
    throw new Error(`role stream field ${key} is not a non-empty string`)
  }
  return value
}

/**
 * The stream-json fields the engine spells in camelCase; {@link wireLine} writes each one in its
 * snake_case wire name. Any other field keeps its name, so a camelCase wire field such as
 * `permissionMode` is written as it is.
 */
const WIRE_SNAKE_FIELDS = [
  "parent_tool_use_id",
  "request_id",
  "session_id",
  "stop_reason",
  "is_error",
  "mcp_servers",
  "input_tokens",
  "output_tokens",
  "output_tokens_details",
  "thinking_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "compact_metadata",
  "pre_tokens",
  "post_tokens",
  "current_permission_mode",
] as const

const WIRE_FIELD_NAMES: ReadonlyMap<string, string> = new Map(
  WIRE_SNAKE_FIELDS.map((wireName) => [camelCaseOf(wireName), wireName]),
)

/** The camelCase engine name of a snake_case wire field. */
function camelCaseOf(wireName: string): string {
  return wireName.replace(/_([a-z0-9])/gu, (_match, letter: string) => letter.toUpperCase())
}

/** Serializes one outgoing stream-json record, with its camelCase engine fields in wire spelling. */
function wireLine(value: unknown): string {
  return JSON.stringify(toWire(value))
}

function toWire(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(toWire)
  }
  if (!isPlainRecord(value)) {
    return value
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [WIRE_FIELD_NAMES.get(key) ?? key, toWire(field)]),
  )
}

export type {
  RoleControlLine,
  RoleEventLine,
  RoleIgnoredLine,
  RoleInitLine,
  RoleResultLine,
  RoleStreamLine,
}
export { parseRoleStreamLine, wireLine }
