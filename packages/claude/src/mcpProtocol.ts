/**
 * Hand-rolled MCP server protocol: dispatch of the JSON-RPC subset the engine needs
 * (initialize, notifications/initialized, notifications/cancelled, tools/list,
 * tools/call and ping). Framing and parsing live in mcpMessages.ts, the stdio loop
 * that drives this dispatch lives in mcpServe.ts, and the tool bodies come from the
 * caller, so this module depends on no SDK and no host.
 */

import { errorMessage } from "@makina/core/errorMessage.ts"
import { journalFailure } from "@makina/core/journal.ts"
import { MAKINA_TOOL_NAMESPACE } from "@makina/core/permissions.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import {
  assertUniqueNames,
  type JsonRpcId,
  type JsonRpcResponse,
  MAX_MCP_LINE_BYTES,
  type McpToolCallResult,
  type McpToolDefinition,
  mcpTextResult,
} from "./contract.ts"
import {
  errorLine,
  exceedsLineCap,
  type FramedLine,
  JSON_RPC_ERRORS,
  type ParsedRequest,
  parseLine,
} from "./mcpMessages.ts"
import { scanTopLevelId } from "./requestIdScanner.ts"

/** Protocol revisions the server answers with, newest first; an unknown client revision gets the newest. */
const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const

/** Server identity advertised in initialize; the version is a placeholder, so no version number is introduced. */
const ENGINE_SERVER_INFO = { name: MAKINA_TOOL_NAMESPACE.name, version: "unversioned" } as const

/** Server identity advertised in the initialize result. */
interface McpServerInfo {
  readonly name: string
  readonly version: string
}

/**
 * Inputs of the protocol: the advertised tools and the single call path into the core. The
 * signal of each call aborts when the client cancels that request; the call must then stop.
 */
interface McpProtocolOptions {
  readonly serverInfo: McpServerInfo
  /** Definitions advertised by tools/list; names must be unique. */
  readonly tools: readonly McpToolDefinition[]
  /** Runs one advertised tool with object arguments; a thrown error becomes an isError result. */
  readonly callTool: (
    name: string,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ) => Promise<McpToolCallResult>
}

/** The transport surface the stdio loop drives. */
interface McpProtocol {
  /**
   * Handles one framed line. Resolves to one serialized response (without its
   * newline) or undefined when nothing is owed, as for notifications, cancelled
   * requests and blank lines. Responses may complete out of order; each carries its id.
   */
  readonly handle: (line: FramedLine) => Promise<string | undefined>
}

/** The tool surface serveMcp drives; the lifecycle's router satisfies it structurally. */
interface McpRouter {
  readonly list: () => readonly McpToolDefinition[]
  /** Runs one tool; `signal` aborts when the client cancels the call or the engine stops. */
  readonly call: (name: string, args: unknown, signal: AbortSignal) => Promise<McpToolCallResult>
}

/** Outcome of one dispatched request: a result, or a JSON-RPC error. */
type DispatchOutcome =
  | { readonly result: unknown }
  | { readonly code: number; readonly message: string }

/** One request the server is serving: its abort handle, and whether the client cancelled it. */
interface InFlightRequest {
  readonly controller: AbortController
  cancelled: boolean
}

/** Per-process state behind one protocol instance. */
interface ProtocolSession {
  readonly serverInfo: McpServerInfo
  readonly definitions: ReadonlyMap<string, McpToolDefinition>
  readonly callTool: McpProtocolOptions["callTool"]
  /** Set by a successful initialize; tools/list and tools/call are refused until then. */
  initialized: boolean
  /** Requests being served, keyed by their JSON-encoded id so a number and a string never collide. */
  readonly inFlight: Map<string, InFlightRequest>
}

/** Creates the protocol for one server process; a duplicate tool name is a configuration error and throws. */
function createMcpProtocol(options: McpProtocolOptions): McpProtocol {
  assertUniqueNames(
    "MCP tool",
    new Set(),
    options.tools.map((tool) => tool.name),
  )
  const definitions = new Map<string, McpToolDefinition>(
    options.tools.map((tool) => [tool.name, tool]),
  )
  const session: ProtocolSession = {
    serverInfo: options.serverInfo,
    definitions,
    callTool: options.callTool,
    initialized: false,
    inFlight: new Map(),
  }
  return {
    handle: (line) => handleFramedLine(session, line),
  }
}

/** Routes one framed line to its reply, its cancellation, its request or nothing. */
function handleFramedLine(session: ProtocolSession, line: FramedLine): Promise<string | undefined> {
  if (line.kind === "oversize") {
    return Promise.resolve(oversizeReply(line.id))
  }
  // The framer caps lines it frames; a line handed over directly is capped here too.
  if (exceedsLineCap(line.text)) {
    return Promise.resolve(oversizeReply(scanTopLevelId(line.text)))
  }
  const parsed = parseLine(line.text)
  if (parsed.kind === "reply") {
    return Promise.resolve(parsed.text)
  }
  if (parsed.kind === "silent") {
    return Promise.resolve(undefined)
  }
  if (parsed.kind === "cancel") {
    cancelRequest(session, parsed.requestId)
    return Promise.resolve(undefined)
  }
  return respond(session, parsed.request)
}

/** Aborts a request the client cancelled; an id this server is not serving is ignored, as MCP allows. */
function cancelRequest(session: ProtocolSession, requestId: JsonRpcId): void {
  const flight = session.inFlight.get(requestKey(requestId))
  if (flight === undefined) {
    return
  }
  flight.cancelled = true
  flight.controller.abort()
}

/** The map key of a request id: its JSON text, so the number 1 and the string "1" stay apart. */
function requestKey(id: JsonRpcId): string {
  return JSON.stringify(id)
}

/**
 * The error reply to an over-cap line, answering the top-level request id the line carried. A
 * line with no id member is a notification, which owes no reply, so it gets none.
 */
function oversizeReply(id: JsonRpcId | undefined): string | undefined {
  if (id === undefined) {
    return undefined
  }
  const message = `message exceeds ${MAX_MCP_LINE_BYTES} bytes`
  return errorLine(id, JSON_RPC_ERRORS.invalidRequest, message)
}

/** Runs one parsed request and serializes its response; a request the client cancelled owes none. */
async function respond(
  session: ProtocolSession,
  request: ParsedRequest,
): Promise<string | undefined> {
  const { id, method, params } = request
  const key = requestKey(id)
  if (session.inFlight.has(key)) {
    return errorLine(
      id,
      JSON_RPC_ERRORS.invalidRequest,
      "a request with this id is already in flight",
    )
  }
  const flight: InFlightRequest = { controller: new AbortController(), cancelled: false }
  session.inFlight.set(key, flight)
  try {
    const outcome = await routeRequest(session, method, params, flight.controller.signal)
    if (flight.cancelled) {
      return undefined
    }
    return outcomeLine(id, outcome)
  } finally {
    session.inFlight.delete(key)
  }
}

/** Serializes one request's outcome as its JSON-RPC result or error. */
function outcomeLine(id: JsonRpcId, outcome: DispatchOutcome): string {
  if ("result" in outcome) {
    const response: JsonRpcResponse = { jsonrpc: "2.0", id, result: outcome.result }
    return JSON.stringify(response)
  }
  return errorLine(id, outcome.code, outcome.message)
}

/** Routes one request to its method; tools/call is the only one that awaits the core. */
function routeRequest(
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
      if (!session.initialized) {
        return notInitialized()
      }
      return { result: { tools: [...session.definitions.values()] } }
    case "tools/call":
      if (!session.initialized) {
        return notInitialized()
      }
      return callTool(session, params, signal)
    default:
      return { code: JSON_RPC_ERRORS.methodNotFound, message: `method not found: ${method}` }
  }
}

/** Negotiates the revision and marks the session initialized; a request without a string revision is refused. */
function initialize(session: ProtocolSession, params: unknown): DispatchOutcome {
  if (!isPlainRecord(params) || typeof params.protocolVersion !== "string") {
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

/**
 * Runs one tools/call. An unknown name is a protocol error (invalid params), as MCP
 * 2025-06-18 specifies; malformed arguments and tool-body failures are isError results.
 */
async function callTool(
  session: ProtocolSession,
  params: unknown,
  signal: AbortSignal,
): Promise<DispatchOutcome> {
  if (!isPlainRecord(params) || typeof params.name !== "string") {
    return { code: JSON_RPC_ERRORS.invalidParams, message: "tools/call needs a tool name" }
  }
  const { name } = params
  if (!session.definitions.has(name)) {
    return { code: JSON_RPC_ERRORS.invalidParams, message: `unknown tool: ${name}` }
  }
  let input: unknown = params.arguments
  if (input === undefined) {
    input = {}
  }
  if (!isPlainRecord(input)) {
    return { result: mcpTextResult("tool arguments must be a JSON object", true) }
  }
  try {
    return { result: await session.callTool(name, input, signal) }
  } catch (error) {
    journalFailure(`tool ${name}`, error)
    return { result: mcpTextResult(errorMessage(error), true) }
  }
}

/** The client's revision when this server speaks it, otherwise the newest revision it speaks. */
function negotiateProtocolVersion(requested: string): string {
  if ((MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested
  }
  return MCP_PROTOCOL_VERSIONS[0]
}

function notInitialized(): DispatchOutcome {
  return { code: JSON_RPC_ERRORS.invalidRequest, message: "server not initialized" }
}

export {
  createMcpProtocol,
  ENGINE_SERVER_INFO,
  MCP_PROTOCOL_VERSIONS,
  type McpProtocol,
  type McpRouter,
}
