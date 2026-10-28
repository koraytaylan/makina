/**
 * Hand-rolled MCP stdio transport: newline-delimited JSON-RPC 2.0 carrying the
 * subset the engine needs (initialize, notifications/initialized, tools/list,
 * tools/call and ping). Framing, the line cap and dispatch live here; the tool
 * bodies come from the caller, so this module depends on no SDK and no host.
 */

import { Buffer } from "node:buffer"
import { errorMessage } from "../errorMessage.ts"
import type {
  JsonRpcId,
  JsonRpcResponse,
  McpToolCallResult,
  McpToolDefinition,
} from "./contract.ts"

/** Longest UTF-8 line the transport accepts; a longer line is refused before it is parsed. */
export const MAX_MCP_LINE_BYTES = 1_048_576

/** Protocol revisions the server answers with, newest first; an unknown client revision gets the newest. */
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const

/** Standard JSON-RPC 2.0 error codes the transport returns. */
export const JSON_RPC_ERRORS = {
  parse: -32_700,
  invalidRequest: -32_600,
  methodNotFound: -32_601,
  invalidParams: -32_602,
} as const

/** One unit the framer hands the protocol: a complete line, or a marker for an over-cap line that was discarded. */
export type FramedLine =
  | { readonly kind: "line"; readonly text: string }
  | { readonly kind: "oversize" }

/** Server identity advertised in the initialize result. */
export interface McpServerInfo {
  readonly name: string
  readonly version: string
}

/** Result of one tool call as the protocol hands it to the transport. */
export interface McpToolOutput {
  readonly content: string
}

/** Inputs of the protocol: the advertised tools and the single call path into the core. */
export interface McpProtocolOptions {
  readonly serverInfo: McpServerInfo
  /** Definitions advertised by tools/list; names must be unique. */
  readonly tools: readonly McpToolDefinition[]
  /** Runs one advertised tool with narrowed object arguments; a thrown error becomes an isError result. */
  readonly callTool: (
    name: string,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ) => Promise<McpToolOutput>
}

/** The transport surface the lifecycle drives. */
export interface McpProtocol {
  /**
   * Handles one framed line. Resolves to one serialized response (without its
   * newline) or undefined when nothing is owed, as for notifications and blank
   * lines. Responses may complete out of order; each carries its request id.
   */
  readonly handle: (line: FramedLine, signal: AbortSignal) => Promise<string | undefined>
}

/** Outcome of one dispatched request: a result, or a JSON-RPC error. */
type DispatchOutcome =
  | { readonly result: unknown }
  | { readonly code: number; readonly message: string }

/** Per-process state behind one protocol instance. */
interface ProtocolSession {
  readonly serverInfo: McpServerInfo
  readonly definitions: ReadonlyMap<string, McpToolDefinition>
  readonly callTool: McpProtocolOptions["callTool"]
  /** Set by a successful initialize; tools/list and tools/call are refused until then. */
  initialized: boolean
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

/** Creates the protocol for one server process; a duplicate tool name is a configuration error and throws. */
export function createMcpProtocol(options: McpProtocolOptions): McpProtocol {
  const definitions = new Map<string, McpToolDefinition>()
  for (const definition of options.tools) {
    if (definitions.has(definition.name)) {
      throw new Error(`duplicate MCP tool name: ${definition.name}`)
    }
    definitions.set(definition.name, definition)
  }
  const session: ProtocolSession = {
    serverInfo: options.serverInfo,
    definitions,
    callTool: options.callTool,
    initialized: false,
  }
  return {
    handle: async (line, signal) => {
      if (line.kind === "oversize" || exceedsLineCap(line.text)) {
        return errorLine(
          null,
          JSON_RPC_ERRORS.invalidRequest,
          `message exceeds ${MAX_MCP_LINE_BYTES} bytes`,
        )
      }
      const parsed = parseLine(line.text)
      if (parsed.kind === "reply") return parsed.text
      if (parsed.kind === "silent") return
      const { id, method, params } = parsed.request
      const outcome = await dispatch(session, method, params, signal)
      if ("result" in outcome) {
        return serialize({ jsonrpc: "2.0", id, result: outcome.result })
      }
      return errorLine(id, outcome.code, outcome.message)
    },
  }
}

/** Splits an input stream into framed lines, bounding any partial line so a flood cannot grow memory. */
export interface LineFramer {
  /** Consumes one chunk and returns every line it completes, in order. */
  readonly push: (chunk: string) => FramedLine[]
  /** Flushes a final unterminated line at end of input; an over-cap pending line is already reported. */
  readonly end: () => FramedLine[]
}

/** Creates a framer: `\n` ends a line, a trailing `\r` is dropped, and an over-cap line is reported once then skipped. */
export function createLineFramer(): LineFramer {
  let pending = ""
  let discarding = false
  const framed = (text: string): FramedLine => {
    const trimmed = text.endsWith("\r") ? text.slice(0, -1) : text
    return exceedsLineCap(trimmed) ? { kind: "oversize" } : { kind: "line", text: trimmed }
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
        if (!discarding) out.push(framed(pending + piece))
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
      const last = discarding || pending.length === 0 ? undefined : framed(pending)
      discarding = false
      pending = ""
      return last === undefined ? [] : [last]
    },
  }
}

/** Parses one line into a refusal reply, a request, or nothing owed; never throws. */
function parseLine(text: string): ParsedLine {
  const trimmed = text.trim()
  if (trimmed.length === 0) return { kind: "silent" }
  let message: unknown
  try {
    message = JSON.parse(trimmed)
  } catch {
    return {
      kind: "reply",
      text: errorLine(null, JSON_RPC_ERRORS.parse, "message is not valid JSON"),
    }
  }
  if (!isPlainObject(message)) {
    return {
      kind: "reply",
      text: errorLine(
        null,
        JSON_RPC_ERRORS.invalidRequest,
        "message must be a JSON object; batches are refused",
      ),
    }
  }
  if (message.jsonrpc !== "2.0") {
    return {
      kind: "reply",
      text: errorLine(null, JSON_RPC_ERRORS.invalidRequest, 'jsonrpc must be "2.0"'),
    }
  }
  if (!("method" in message)) {
    // Replies to requests this server never sends are ignored; anything else without a method is refused.
    if ("result" in message || "error" in message) return { kind: "silent" }
    return {
      kind: "reply",
      text: errorLine(null, JSON_RPC_ERRORS.invalidRequest, "method is required"),
    }
  }
  // Notifications, including notifications/initialized and cancellations, are acknowledged by silence.
  if (!("id" in message)) return { kind: "silent" }
  const id = message.id
  if (!isJsonRpcId(id)) {
    return {
      kind: "reply",
      text: errorLine(
        null,
        JSON_RPC_ERRORS.invalidRequest,
        "id must be a string, a number or null",
      ),
    }
  }
  if (typeof message.method !== "string") {
    return {
      kind: "reply",
      text: errorLine(id, JSON_RPC_ERRORS.invalidRequest, "method must be a string"),
    }
  }
  return { kind: "request", request: { id, method: message.method, params: message.params } }
}

/** Routes one request to its method; tools/call is the only one that awaits the core. */
function dispatch(
  session: ProtocolSession,
  method: string,
  params: unknown,
  signal: AbortSignal,
): DispatchOutcome | Promise<DispatchOutcome> {
  switch (method) {
    case "ping":
      return { result: {} }
    case "initialize":
      return initialize(session, params)
    case "tools/list":
      return session.initialized
        ? { result: { tools: [...session.definitions.values()] } }
        : notInitialized()
    case "tools/call":
      return session.initialized ? callTool(session, params, signal) : notInitialized()
    default:
      return { code: JSON_RPC_ERRORS.methodNotFound, message: `method not found: ${method}` }
  }
}

/** Negotiates the revision and marks the session initialized; a request without a string revision is refused. */
function initialize(session: ProtocolSession, params: unknown): DispatchOutcome {
  if (!isPlainObject(params) || typeof params.protocolVersion !== "string") {
    return { code: JSON_RPC_ERRORS.invalidParams, message: "initialize needs a protocolVersion" }
  }
  session.initialized = true
  return {
    result: {
      protocolVersion: negotiateProtocolVersion(params.protocolVersion),
      capabilities: { tools: { listChanged: false } },
      serverInfo: session.serverInfo,
    },
  }
}

/** Runs one tools/call: unknown names and non-object arguments become isError results, a thrown tool error too. */
async function callTool(
  session: ProtocolSession,
  params: unknown,
  signal: AbortSignal,
): Promise<DispatchOutcome> {
  if (!isPlainObject(params) || typeof params.name !== "string") {
    return { code: JSON_RPC_ERRORS.invalidParams, message: "tools/call needs a tool name" }
  }
  const name = params.name
  if (!session.definitions.has(name)) {
    return { result: toolResult(`unknown tool: ${name}`, true) }
  }
  const input = params.arguments === undefined ? {} : params.arguments
  if (!isPlainObject(input)) {
    return { result: toolResult("tool arguments must be a JSON object", true) }
  }
  try {
    const output = await session.callTool(name, input, signal)
    return { result: toolResult(output.content, false) }
  } catch (error) {
    return { result: toolResult(errorMessage(error), true) }
  }
}

/** Whether a line's UTF-8 length exceeds the cap; the unit length short-circuits the byte count. */
function exceedsLineCap(text: string): boolean {
  return text.length > MAX_MCP_LINE_BYTES || Buffer.byteLength(text, "utf8") > MAX_MCP_LINE_BYTES
}

/** The client's revision when this server speaks it, otherwise the newest revision it speaks. */
function negotiateProtocolVersion(requested: string): string {
  return (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : MCP_PROTOCOL_VERSIONS[0]
}

function toolResult(text: string, isError: boolean): McpToolCallResult {
  return { content: [{ type: "text", text }], isError }
}

function notInitialized(): DispatchOutcome {
  return { code: JSON_RPC_ERRORS.invalidRequest, message: "server not initialized" }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || typeof value === "number"
}

function errorLine(id: JsonRpcId, code: number, message: string): string {
  return serialize({ jsonrpc: "2.0", id, error: { code, message } })
}

function serialize(response: JsonRpcResponse): string {
  return JSON.stringify(response)
}
