/**
 * Token readers of the request-id scanner: a captured JSON key or value, read as its
 * value, or as nothing when it is not that kind of JSON.
 */

import { parseJsonText } from "@makina/core/jsonSpans.ts"
import { isJsonRpcId, type JsonRpcId } from "./contract.ts"

/** The member key a captured key token spells, or undefined when it is not a JSON string. */
function keyOf(raw: string): string | undefined {
  const value = parseJsonText(raw)
  if (typeof value === "string") {
    return value
  }
  return undefined
}

/** The id a captured value token spells, or null when it is not a valid JSON-RPC id. */
function idOf(raw: string): JsonRpcId {
  const value = parseJsonText(raw)
  if (isJsonRpcId(value)) {
    return value
  }
  return null
}

export { idOf, keyOf }
