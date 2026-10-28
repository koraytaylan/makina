/**
 * Framing and parsing of the hand-rolled MCP stdio transport: newline-delimited
 * JSON-RPC 2.0 lines, the line cap, and the classification of one line into a
 * refusal reply, a request, or nothing owed. No dispatch happens here.
 */

import { Buffer } from "node:buffer"
import { isPlainRecord } from "../record.ts"
import { isJsonRpcId, type JsonRpcId, type JsonRpcResponse } from "./contract.ts"
import { createIdScanner, type IdScanner, scanTopLevelId } from "./requestIdScanner.ts"

/** Longest UTF-8 line the transport accepts; a longer line is refused before it is parsed. */
const MAX_MCP_LINE_BYTES = 1_048_576

/** Longest pending partial line kept before it is discarded: the cap plus the CR of a CRLF terminator. */
const MAX_PENDING_UNITS = MAX_MCP_LINE_BYTES + 1

/** Standard JSON-RPC 2.0 error codes the transport returns. */
const JSON_RPC_ERRORS = {
  parse: -32_700,
  invalidRequest: -32_600,
  methodNotFound: -32_601,
  invalidParams: -32_602,
} as const

/**
 * One unit the framer hands the protocol: a complete line, or an over-cap line that was
 * discarded, carrying the id its top-level "id" member held (undefined when it had none).
 */
type FramedLine =
  | { readonly kind: "line"; readonly text: string }
  | { readonly kind: "oversize"; readonly id: JsonRpcId | undefined }

/** Splits an input stream into framed lines, bounding any partial line so a flood cannot grow memory. */
interface LineFramer {
  /** Consumes one chunk and returns every line it completes, in order. */
  readonly push: (chunk: string) => FramedLine[]
  /** Flushes a final unterminated line at end of input; an over-cap pending line is reported here too. */
  readonly end: () => FramedLine[]
}

/** A request the parser accepted, with its id already validated. */
interface ParsedRequest {
  readonly id: JsonRpcId
  readonly method: string
  readonly params: unknown
}

/** What one text line means to the server: a refusal reply, a request to dispatch, a cancellation, or nothing owed. */
type ParsedLine =
  | { readonly kind: "reply"; readonly text: string }
  | { readonly kind: "request"; readonly request: ParsedRequest }
  | { readonly kind: "cancel"; readonly requestId: JsonRpcId }
  | { readonly kind: "silent" }

/**
 * Creates a framer: `\n` ends a line and a trailing `\r` is dropped. An over-cap line is reported
 * once, with its id, when it ends; its bytes are scanned for that id as they arrive, never buffered.
 */
function createLineFramer(): LineFramer {
  let pending = ""
  /** Reads the id of an over-cap line while its remainder streams past; defined only while one is discarded. */
  let discarded: IdScanner | undefined
  const framed = (text: string): FramedLine => {
    const trimmed = stripCarriageReturn(text)
    if (exceedsLineCap(trimmed)) {
      return { kind: "oversize", id: scanTopLevelId(trimmed) }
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
        if (discarded === undefined) {
          out.push(framed(pending + piece))
        } else {
          discarded.feed(piece)
          out.push({ kind: "oversize", id: discarded.id() })
        }
        discarded = undefined
        pending = ""
        newline = rest.indexOf("\n")
      }
      if (discarded === undefined) {
        pending += rest
        // UTF-8 bytes are never fewer than UTF-16 units, so exceeding the cap in units is decisive.
        // The CR of a CRLF terminator may arrive later, so the decision waits for one more unit.
        if (pending.length > MAX_PENDING_UNITS) {
          discarded = createIdScanner()
          discarded.feed(pending)
          pending = ""
        }
      } else {
        discarded.feed(rest)
      }
      return out
    },
    end: () => {
      if (discarded !== undefined) {
        const line: FramedLine = { kind: "oversize", id: discarded.id() }
        discarded = undefined
        pending = ""
        return [line]
      }
      if (pending.length === 0) {
        return []
      }
      const last = framed(pending)
      pending = ""
      return [last]
    },
  }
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
  // Notifications are acknowledged by silence, except a cancellation, which stops the request it names.
  if (!("id" in message)) {
    return cancellationOf(message)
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

/** The cancellation a notifications/cancelled message names; any other notification is silent. */
function cancellationOf(message: Record<string, unknown>): ParsedLine {
  const { method, params } = message
  if (method !== "notifications/cancelled" || !isPlainRecord(params)) {
    return { kind: "silent" }
  }
  const { requestId } = params
  if (requestId === null || !isJsonRpcId(requestId)) {
    return { kind: "silent" }
  }
  return { kind: "cancel", requestId }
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
  serialize,
}
