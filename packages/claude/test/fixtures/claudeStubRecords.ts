/**
 * Part of the Claude role-process stub: see claudeStub.ts. It also authors the test-side stream-json records
 * ({@link wireLine}): fixtures write the engine's camelCase field names and each one is emitted in its snake_case wire spelling,
 * so the wire form the role parser reads is pinned here, not in production.
 */

import { readFileSync } from "node:fs"
import process from "node:process"
import { isPlainRecord } from "@makina/core/record.ts"
import { ROLE_PERMISSION_MODE } from "../../src/roleSession.ts"
import { STUB_INIT, STUB_MCP_STATUS, STUB_TOOLS } from "./claudeStubNames.ts"
import type { StubState } from "./claudeStubTurns.ts"

/** The stream-json fields the fixtures spell in camelCase; {@link wireLine} writes each one in its snake_case wire name. */
const WIRE_SNAKE_FIELDS = [
  "api_error",
  "api_error_status",
  "is_api_error_message",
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

/** The camelCase authoring name of a snake_case wire field. */
function camelCaseOf(wireName: string): string {
  return wireName.replace(/_(?<letter>[a-z0-9])/gu, (_match, letter: string) =>
    letter.toUpperCase(),
  )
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

/** Serializes one fixture record, with its camelCase fields in wire spelling. */
function wireLine(value: unknown): string {
  return JSON.stringify(toWire(value))
}

/** The diagnostic of the API failure record {@link apiFailureLine} writes. */
const API_FAILURE_TEXT = "API Error: Connection refused (ECONNREFUSED)"

/**
 * The record `claude -p` writes for a failed request, with `fields` over the shape it gave a refused connection.
 * A 5xx reply adds `apiErrorStatus`; a failed connection has none, and its `apiError` names the cause.
 */
function apiFailureLine(fields: Readonly<Record<string, unknown>> = {}): string {
  return wireLine({
    type: "assistant",
    isApiErrorMessage: true,
    error: "server_error",
    apiError: "connection_failed",
    ...fields,
    message: {
      id: "msg_failed",
      model: "<synthetic>",
      stopReason: "stop_sequence",
      content: [{ type: "text", text: API_FAILURE_TEXT }],
    },
  })
}

/** A session id no stub run serves, reported by the "result-session" mode. */
const OTHER_SESSION_ID = "00000000-0000-4000-8000-000000000000"

function parseOverride(name: string): Json {
  const text = Bun.env[name]
  if (text === undefined || text === "") {
    return {}
  }
  return JSON.parse(text) as Json
}

/** The tools the stub reports: its scenario's list, or read and write. */
function stubTools(): unknown {
  const listed = Bun.env[STUB_TOOLS]
  if (listed === undefined) {
    return ["Read", "Write"]
  }
  return JSON.parse(listed)
}

function mcpServerNames(path: string | undefined): string[] {
  if (path === undefined) {
    return []
  }
  const config = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Json }
  return Object.keys(config.mcpServers ?? {})
}

/** Per-turn usage the stub reports: 9 output tokens of which 4 are thinking. */
const ZERO_USAGE = {
  inputTokens: 2,
  outputTokens: 9,
  cacheReadInputTokens: 11,
  cacheCreationInputTokens: 14,
  outputTokensDetails: { thinkingTokens: 4 },
}

/** Delay before the stub answers a turn, so an interrupt can land while it is in flight. */
const SLEEP_MS = 5

/** Bytes written without a newline, past the role's stream-line bound. */
const OVERSIZE_RECORD_BYTES = 5_000_000

/** Exit status of a process that dies on its first turn. */
const EXIT_ON_TURN_CODE = 3

/** Keeps a stub that ignores stdin close alive until it is terminated. */
const IGNORE_CLOSE_TICK_MS = 1000

type Json = Record<string, unknown>

/** The session a result reports: the other session in "result-session" mode, the stub's own otherwise. */
function sessionOfResult(state: StubState): string {
  if (state.mode === "result-session") {
    return OTHER_SESSION_ID
  }
  return state.sessionId
}

function argValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  if (index === -1) {
    return undefined
  }
  return argv[index + 1]
}

function emit(record: Json): void {
  process.stdout.write(`${wireLine(record)}\n`)
}

function initRecord(argv: readonly string[], sessionId: string): Json {
  const servers = mcpServerNames(argValue(argv, "--mcp-config"))
  const status = Bun.env[STUB_MCP_STATUS] ?? "connected"
  const tools = stubTools()
  return {
    type: "system",
    subtype: "init",
    cwd: process.cwd(),
    sessionId,
    tools,
    mcpServers: servers.map((name) => ({ name, status })),
    model: "claude-haiku-5-5",
    permissionMode: ROLE_PERMISSION_MODE,
    ...parseOverride(STUB_INIT),
  }
}

/**
 * A turn's result record as Claude writes it: a success carries its result text, and an error subtype
 * carries its provider diagnostics in an errors list instead.
 */
function resultRecord(sessionId: string, text: string, subtype: string, usage: Json): Json {
  const isError = subtype !== "success"
  const record = { type: "result", subtype, isError, sessionId, usage }
  if (isError) {
    return { ...record, errors: [text] }
  }
  return { ...record, result: text }
}

/** Usage an interrupted turn's result reports: none, as Claude Code's does for a stopped turn. */
const INTERRUPTED_RESULT_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  outputTokensDetails: { thinkingTokens: 0 },
}

/** Assistant records an "event-flood" turn writes: more than a role process may record. */
const FLOOD_RECORDS = 100_001

/** Writes `count` assistant records that carry no content, each a non-terminal event of the role record. */
function emitFloodRecords(sessionId: string, count: number): void {
  for (let index = 0; index < count; index += 1) {
    emit({
      type: "assistant",
      message: {
        id: `msg_flood_${index}`,
        model: "claude-haiku-5-5",
        stopReason: null,
        content: [],
      },
      sessionId,
    })
  }
}

export {
  API_FAILURE_TEXT,
  apiFailureLine,
  argValue,
  EXIT_ON_TURN_CODE,
  emit,
  emitFloodRecords,
  FLOOD_RECORDS,
  IGNORE_CLOSE_TICK_MS,
  INTERRUPTED_RESULT_USAGE,
  initRecord,
  type Json,
  mcpServerNames,
  OTHER_SESSION_ID,
  OVERSIZE_RECORD_BYTES,
  parseOverride,
  resultRecord,
  SLEEP_MS,
  sessionOfResult,
  stubTools,
  wireLine,
  ZERO_USAGE,
}
