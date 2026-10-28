/**
 * Token readers of the request-id scanner: a captured JSON key or value, read as its
 * value, or as nothing when it is not that kind of JSON.
 */

import type { JsonRpcId } from "./contract.ts"

/** The member key a captured key token spells, or undefined when it is not a JSON string. */
function keyOf(raw: string): string | undefined {
  const token = parseCapturedToken(raw)
  if (token === undefined || typeof token.value !== "string") {
    return undefined
  }
  return token.value
}

/** The id a captured value token spells, or null when it is not a valid JSON-RPC id. */
function idOf(raw: string): JsonRpcId {
  const token = parseCapturedToken(raw)
  if (token === undefined || !isWireId(token.value)) {
    return null
  }
  return token.value
}

/** Parses one captured token; undefined when it is not JSON (a SyntaxError), never for any other failure. */
function parseCapturedToken(raw: string): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(raw) }
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined
    }
    throw error
  }
}

/** Whether a parsed value is an id a reply can carry: a string, a finite number or null. */
function isWireId(value: unknown): value is JsonRpcId {
  if (typeof value === "number") {
    return Number.isFinite(value)
  }
  return value === null || typeof value === "string"
}

export { idOf, keyOf }
