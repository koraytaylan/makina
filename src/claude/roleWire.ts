/**
 * The outgoing side of the stream-json wire: the engine writes camelCase records and every field it
 * names in camelCase goes out in its snake_case wire spelling.
 */

import { isPlainRecord } from "../record.ts"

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

export { wireLine }
