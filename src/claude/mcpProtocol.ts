/**
 * Hand-rolled MCP stdio server: dispatch of the JSON-RPC subset the engine needs
 * (initialize, notifications/initialized, tools/list, tools/call and ping) and
 * the stdio loop that serves it. Framing and parsing live in mcpMessages.ts; the
 * tool bodies come from the caller, so this module depends on no SDK and no host.
 */

import { errorMessage } from "../errorMessage.ts"
import { MAKINA_TOOL_NAMESPACE } from "../permissions.ts"
import { isPlainRecord } from "../record.ts"
import {
  type JsonRpcId,
  type JsonRpcResponse,
  type McpToolCallResult,
  type McpToolDefinition,
  mcpTextResult,
} from "./contract.ts"
import {
  errorLine,
  exceedsLineCap,
  type FramedLine,
  JSON_RPC_ERRORS,
  MAX_MCP_LINE_BYTES,
  type ParsedRequest,
  parseLine,
  serialize,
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

/** Inputs of the protocol: the advertised tools and the single call path into the core. */
interface McpProtocolOptions {
  readonly serverInfo: McpServerInfo
  /** Definitions advertised by tools/list; names must be unique. */
  readonly tools: readonly McpToolDefinition[]
  /** Runs one advertised tool with object arguments; a thrown error becomes an isError result. */
  readonly callTool: (
    name: string,
    input: Readonly<Record<string, unknown>>,
  ) => Promise<McpToolCallResult>
}

/** The transport surface the stdio loop drives. */
interface McpProtocol {
  /**
   * Handles one framed line. Resolves to one serialized response (without its
   * newline) or undefined when nothing is owed, as for notifications and blank
   * lines. Responses may complete out of order; each carries its request id.
   */
  readonly handle: (line: FramedLine) => Promise<string | undefined>
}

/** The tool surface serveMcp drives; the lifecycle's router satisfies it structurally. */
interface McpRouter {
  readonly list: () => readonly McpToolDefinition[]
  readonly call: (name: string, args: unknown) => Promise<McpToolCallResult>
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

/** Creates the protocol for one server process; a duplicate tool name is a configuration error and throws. */
function createMcpProtocol(options: McpProtocolOptions): McpProtocol {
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
    handle: (line) => {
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
      return respond(session, parsed.request)
    },
  }
}

/** The error reply to an over-cap line, answering the top-level request id the line carried. */
function oversizeReply(id: JsonRpcId): string {
  const message = `message exceeds ${MAX_MCP_LINE_BYTES} bytes`
  return errorLine(id, JSON_RPC_ERRORS.invalidRequest, message)
}

/**
 * Serves MCP over framed input until the input ends or `signal` aborts, writing each
 * response as soon as its request resolves. Responses still in flight when the loop
 * stops are awaited before it returns; the caller aborts the work it must not finish.
 */
async function serveMcp(
  input: AsyncIterable<FramedLine>,
  output: (line: string) => void,
  signal: AbortSignal,
  router: McpRouter,
): Promise<void> {
  const protocol = createMcpProtocol({
    serverInfo: ENGINE_SERVER_INFO,
    tools: router.list(),
    callTool: (name, args) => router.call(name, args),
  })
  const pending = new Set<Promise<void>>()
  let failure: { readonly error: unknown } | undefined
  for await (const line of input) {
    if (signal.aborted) {
      break
    }
    const task: Promise<void> = protocol
      .handle(line)
      .then(
        (reply) => {
          if (reply !== undefined) {
            output(reply)
          }
        },
        (error: unknown) => {
          failure ??= { error }
        },
      )
      .finally(() => pending.delete(task))
    pending.add(task)
  }
  await Promise.all(pending)
  if (failure !== undefined) {
    throw new Error(`MCP stdio loop failed: ${errorMessage(failure.error)}`)
  }
}

/** Runs one parsed request and serializes its JSON-RPC response. */
async function respond(session: ProtocolSession, request: ParsedRequest): Promise<string> {
  const { id, method, params } = request
  const outcome = await dispatch(session, method, params)
  if ("result" in outcome) {
    const response: JsonRpcResponse = { jsonrpc: "2.0", id, result: outcome.result }
    return serialize(response)
  }
  return errorLine(id, outcome.code, outcome.message)
}

/** Routes one request to its method; tools/call is the only one that awaits the core. */
function dispatch(
  session: ProtocolSession,
  method: string,
  params: unknown,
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
      return callTool(session, params)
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
async function callTool(session: ProtocolSession, params: unknown): Promise<DispatchOutcome> {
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
    return { result: await session.callTool(name, input) }
  } catch (error) {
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
  type McpProtocolOptions,
  type McpRouter,
  type McpServerInfo,
  serveMcp,
}
