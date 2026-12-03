import { isPlainJsonObject } from "../../core/src/record.ts"
import {
  BRIDGE_CALL_NAMES,
  type BridgeCallName,
  type BridgeJson,
  HOST_REQUEST_ID_PATTERN,
  MAX_BRIDGE_JSON_DEPTH,
  MAX_PAYLOAD_BYTES,
} from "./bridgeProtocol.ts"

/** Whether a value is a non-empty string of at most `max` characters: the bound every bridge text field names. */
function isBoundedNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max
}

/** Whether a value names one of the calls the mod makes over the engine server's socket. */
function isBridgeCallName(value: unknown): value is BridgeCallName {
  return (BRIDGE_CALL_NAMES as readonly unknown[]).includes(value)
}

/** Whether a value is a queue id the bridge can have issued. */
function isQueueId(value: unknown): value is string {
  return typeof value === "string" && HOST_REQUEST_ID_PATTERN.test(value)
}

/** Whether a JSON value's UTF-8 encoding fits MAX_PAYLOAD_BYTES. */
function isWithinPayloadBound(payload: BridgeJson): boolean {
  return encodedByteLength(payload) <= MAX_PAYLOAD_BYTES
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
  isBridgeCallName,
  isBridgeJson,
  isQueueId,
  isWithinPayloadBound,
}
