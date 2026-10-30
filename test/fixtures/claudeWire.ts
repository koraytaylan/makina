/**
 * Test-side authoring of stream-json records: fixtures write the engine's camelCase field names and {@link wireLine} emits
 * each one in its snake_case wire spelling, so the wire form the role parser reads is pinned here, not in production.
 */

import { isPlainRecord } from "../../src/record.ts"

/** The stream-json fields the fixtures spell in camelCase; {@link wireLine} writes each one in its snake_case wire name. */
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

/** The camelCase authoring name of a snake_case wire field. */
function camelCaseOf(wireName: string): string {
  return wireName.replace(/_([a-z0-9])/gu, (_match, letter: string) => letter.toUpperCase())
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

export { wireLine }
