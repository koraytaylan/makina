/**
 * Framing and parsing of the hand-rolled MCP stdio transport: newline-delimited
 * JSON-RPC 2.0 lines, the line cap, and the classification of one line into a
 * refusal reply, a request, or nothing owed. No dispatch happens here.
 */

import { Buffer } from "node:buffer"
import type { JsonRpcId, JsonRpcResponse } from "./contract.ts"

/** Longest UTF-8 line the transport accepts; a longer line is refused before it is parsed. */
const MAX_MCP_LINE_BYTES = 1_048_576

/** Standard JSON-RPC 2.0 error codes the transport returns. */
const JSON_RPC_ERRORS = {
  parse: -32_700,
  invalidRequest: -32_600,
  methodNotFound: -32_601,
  invalidParams: -32_602,
} as const

/** One unit the framer hands the protocol: a complete line, or a marker for an over-cap line that was discarded. */
type FramedLine = { readonly kind: "line"; readonly text: string } | { readonly kind: "oversize" }

/** Splits an input stream into framed lines, bounding any partial line so a flood cannot grow memory. */
interface LineFramer {
  /** Consumes one chunk and returns every line it completes, in order. */
  readonly push: (chunk: string) => FramedLine[]
  /** Flushes a final unterminated line at end of input; an over-cap pending line is already reported. */
  readonly end: () => FramedLine[]
}

/** A request the parser accepted, with its id already validated. */
interface ParsedRequest {
  readonly id: JsonRpcId
  readonly method: string
  readonly params: unknown
}

/** What one text line means to the server: a refusal reply, a request to dispatch, or nothing owed. */
type ParsedLine =
  | { readonly kind: "reply"; readonly text: string }
  | { readonly kind: "request"; readonly request: ParsedRequest }
  | { readonly kind: "silent" }

/** Creates a framer: `\n` ends a line, a trailing `\r` is dropped, and an over-cap line is reported once then skipped. */
function createLineFramer(): LineFramer {
  let pending = ""
  let discarding = false
  const framed = (text: string): FramedLine => {
    const trimmed = stripCarriageReturn(text)
    if (exceedsLineCap(trimmed)) {
      return { kind: "oversize" }
    }
    return { kind: "line", text: trimmed }
  }
  return {
    push: (chunk) => {
      const out: FramedLine[] = []
      let rest = chunk
      let newline = rest.indexOf("\n")
      while (newline !== -1) {
        const piece = rest.slice(0, newline)
        rest = rest.slice(newline + 1)
        // A discarded over-cap line was already reported; its terminator only ends the skip.
        if (!discarding) {
          out.push(framed(pending + piece))
        }
        discarding = false
        pending = ""
        newline = rest.indexOf("\n")
      }
      if (!discarding) {
        pending += rest
        // UTF-8 bytes are never fewer than UTF-16 units, so exceeding the cap in units is decisive.
        if (pending.length > MAX_MCP_LINE_BYTES) {
          out.push({ kind: "oversize" })
          pending = ""
          discarding = true
        }
      }
      return out
    },
    end: () => {
      const last: FramedLine[] = []
      if (!discarding && pending.length > 0) {
        last.push(framed(pending))
      }
      discarding = false
      pending = ""
      return last
    },
  }
}

/** Parses one line into a refusal reply, a request, or nothing owed; never throws. */
function parseLine(text: string): ParsedLine {
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    return { kind: "silent" }
  }
  let message: unknown
  try {
    message = JSON.parse(trimmed)
  } catch {
    return refusal(null, JSON_RPC_ERRORS.parse, "message is not valid JSON")
  }
  if (!isPlainObject(message)) {
    return refusal(
      null,
      JSON_RPC_ERRORS.invalidRequest,
      "message must be a JSON object; batches are refused",
    )
  }
  if (message.jsonrpc !== "2.0") {
    return refusal(null, JSON_RPC_ERRORS.invalidRequest, 'jsonrpc must be "2.0"')
  }
  if (!("method" in message)) {
    // Replies to requests this server never sends are ignored; anything else without a method is refused.
    if ("result" in message || "error" in message) {
      return { kind: "silent" }
    }
    return refusal(null, JSON_RPC_ERRORS.invalidRequest, "method is required")
  }
  // Notifications, including notifications/initialized and cancellations, are acknowledged by silence.
  if (!("id" in message)) {
    return { kind: "silent" }
  }
  const { id, method, params } = message
  if (!isJsonRpcId(id)) {
    return refusal(null, JSON_RPC_ERRORS.invalidRequest, "id must be a string, a number or null")
  }
  if (typeof method !== "string") {
    return refusal(id, JSON_RPC_ERRORS.invalidRequest, "method must be a string")
  }
  return { kind: "request", request: { id, method, params } }
}

/** Whether a line's UTF-8 length exceeds the cap; the unit length short-circuits the byte count. */
function exceedsLineCap(text: string): boolean {
  return text.length > MAX_MCP_LINE_BYTES || Buffer.byteLength(text, "utf8") > MAX_MCP_LINE_BYTES
}

/** Drops one trailing carriage return, the CRLF terminator of a line. */
function stripCarriageReturn(text: string): string {
  if (!text.endsWith("\r")) {
    return text
  }
  return text.slice(0, -1)
}

/** A reply-only classification: the refusal is written back and no request is dispatched. */
function refusal(id: JsonRpcId, code: number, message: string): ParsedLine {
  return { kind: "reply", text: errorLine(id, code, message) }
}

/** Serializes a JSON-RPC error response. */
function errorLine(id: JsonRpcId, code: number, message: string): string {
  return serialize({ jsonrpc: "2.0", id, error: { code, message } })
}

/** Serializes one JSON-RPC response without its newline. */
function serialize(response: JsonRpcResponse): string {
  return JSON.stringify(response)
}

/** Whether a value is a non-array object; the caller narrows its fields. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || typeof value === "number"
}

export {
  createLineFramer,
  errorLine,
  exceedsLineCap,
  type FramedLine,
  isPlainObject,
  JSON_RPC_ERRORS,
  type LineFramer,
  MAX_MCP_LINE_BYTES,
  type ParsedLine,
  type ParsedRequest,
  parseLine,
  serialize,
}
