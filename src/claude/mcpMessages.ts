/**
 * Framing and parsing of the hand-rolled MCP stdio transport: newline-delimited
 * JSON-RPC 2.0 lines, the line cap, and the classification of one line into a
 * refusal reply, a request, or nothing owed. No dispatch happens here.
 */

import { Buffer } from "node:buffer"
import { codePointPrefix } from "../excerpt.ts"
import { isPlainRecord } from "../record.ts"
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

/** Longest prefix of an over-cap line kept so its request id can still be answered. */
const MAX_OVERSIZE_PREFIX_CHARS = 4096

/**
 * One unit the framer hands the protocol: a complete line, or a marker for an over-cap line
 * that was discarded, carrying the line's leading characters for id recovery.
 */
type FramedLine =
  | { readonly kind: "line"; readonly text: string }
  | { readonly kind: "oversize"; readonly prefix: string }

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
      return oversize(trimmed)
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
          out.push(oversize(pending))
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

/** The marker of an over-cap line, keeping only its leading characters. */
function oversize(text: string): FramedLine {
  return { kind: "oversize", prefix: codePointPrefix(text, MAX_OVERSIZE_PREFIX_CHARS) }
}

/**
 * Frames a byte stream such as stdin into lines. UTF-8 is decoded incrementally, so a
 * character split across chunks survives, and only `\n` ends a line.
 */
async function* frameChunks(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<FramedLine> {
  const framer = createLineFramer()
  const decoder = new TextDecoder()
  for await (const chunk of chunks) {
    yield* framer.push(decoder.decode(chunk, { stream: true }))
  }
  yield* framer.push(decoder.decode())
  yield* framer.end()
}

/** Matches the leading `"id"` member of an over-cap request: a bounded string, an integer or null. */
const LEADING_ID_PATTERN = /"id"\s*:\s*("(?:[^"\\]|\\.){0,128}"|-?(?:0|[1-9][0-9]{0,15})|null)/u

/**
 * The request id of an over-cap line, read from its kept prefix for the error reply; null
 * when no id token is present. Best effort: the reply id only routes the error to its caller.
 */
function recoverRequestId(prefix: string): JsonRpcId {
  const match = LEADING_ID_PATTERN.exec(prefix)
  if (match === null) {
    return null
  }
  const [, token = "null"] = match
  try {
    return JSON.parse(token) as JsonRpcId
  } catch (error) {
    // A token the pattern admits but JSON rejects (a raw control character) has no usable id.
    if (error instanceof SyntaxError) {
      return null
    }
    throw error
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
  if (!isPlainRecord(message)) {
    return refusal(
      null,
      JSON_RPC_ERRORS.invalidRequest,
      "message must be a JSON object; batches are refused",
    )
  }
  if (message.jsonrpc !== "2.0") {
    return refusal(messageId(message), JSON_RPC_ERRORS.invalidRequest, 'jsonrpc must be "2.0"')
  }
  if (!("method" in message)) {
    // Replies to requests this server never sends are ignored; anything else without a method is refused.
    if ("result" in message || "error" in message) {
      return { kind: "silent" }
    }
    return refusal(messageId(message), JSON_RPC_ERRORS.invalidRequest, "method is required")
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

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || typeof value === "number"
}

/** The message's own id when it is a valid JSON-RPC id, so its refusal reaches the caller waiting on it. */
function messageId(message: Record<string, unknown>): JsonRpcId {
  if (isJsonRpcId(message.id)) {
    return message.id
  }
  return null
}

export {
  createLineFramer,
  errorLine,
  exceedsLineCap,
  type FramedLine,
  frameChunks,
  JSON_RPC_ERRORS,
  type LineFramer,
  MAX_MCP_LINE_BYTES,
  type ParsedLine,
  type ParsedRequest,
  parseLine,
  recoverRequestId,
  serialize,
}
