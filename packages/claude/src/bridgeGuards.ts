import { isPlainJsonObject } from "../../core/src/record.ts"
import {
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_TOOL_NAMES,
  type BridgeJson,
  type BridgeToolName,
  HOST_REQUEST_ID_PATTERN,
  MAX_BRIDGE_JSON_DEPTH,
  MAX_PAYLOAD_BYTES,
} from "./bridgeProtocol.ts"

/** Whether a value is a non-empty string of at most `max` characters: the bound every bridge text field names. */
function isBoundedNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max
}

/** Whether a value names one of the bridge MCP tools. */
function isBridgeToolName(value: unknown): value is BridgeToolName {
  return (BRIDGE_TOOL_NAMES as readonly unknown[]).includes(value)
}

/** Whether a value is a queue id the bridge can have issued. */
function isQueueId(value: unknown): value is string {
  return typeof value === "string" && HOST_REQUEST_ID_PATTERN.test(value)
}

/** Whether a JSON value's UTF-8 encoding fits MAX_PAYLOAD_BYTES. */
function isWithinPayloadBound(payload: BridgeJson): boolean {
  return encodedByteLength(payload) <= MAX_PAYLOAD_BYTES
}

/** Whether a value is an integer in [0, BRIDGE_POLL_WAIT_MS]; out-of-range values are refused, never clamped. */
function isValidPollWaitMs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= BRIDGE_POLL_WAIT_MS
  )
}

/** Whether a value is a JSON value that crosses the bridge: plain objects and arrays, finite numbers, bounded depth. */
function isBridgeJson(value: unknown, depth = 0): value is BridgeJson {
  if (depth > MAX_BRIDGE_JSON_DEPTH) {
    return false
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
  }
  if (Array.isArray(value)) {
    // A for-of loop visits holes as undefined; `every` would skip them and admit sparse arrays.
    for (const item of value) {
      if (!isBridgeJson(item, depth + 1)) {
        return false
      }
    }
    return true
  }
  if (!isPlainJsonObject(value)) {
    return false
  }
  return Object.keys(value).every((key) => isBridgeJson(value[key], depth + 1))
}

/** UTF-8 byte length of a value's JSON text. */
function encodedByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

export {
  encodedByteLength,
  isBoundedNonEmptyString,
  isBridgeJson,
  isBridgeToolName,
  isQueueId,
  isValidPollWaitMs,
  isWithinPayloadBound,
}
