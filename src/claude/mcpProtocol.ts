/**
 * Hand-rolled MCP stdio server: dispatch of the JSON-RPC subset the engine needs
 * (initialize, notifications/initialized, tools/list, tools/call and ping) and
 * the stdio loop that serves it. Framing and parsing live in mcpMessages.ts; the
 * tool bodies come from the caller, so this module depends on no SDK and no host.
 */

import { errorMessage } from "../errorMessage.ts"
import type { McpToolCallResult, McpToolDefinition } from "./contract.ts"
import {
  errorLine,
  exceedsLineCap,
  type FramedLine,
  isPlainObject,
  JSON_RPC_ERRORS,
  MAX_MCP_LINE_BYTES,
  type ParsedRequest,
  parseLine,
  serialize,
} from "./mcpMessages.ts"

/** Protocol revisions the server answers with, newest first; an unknown client revision gets the newest. */
const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const

/** Server identity advertised in initialize; the version is a placeholder, so no version number is introduced. */
const ENGINE_SERVER_INFO = { name: "makina", version: "unversioned" } as const

/** Server identity advertised in the initialize result. */
interface McpServerInfo {
  readonly name: string
  readonly version: string
}

/** Result of one tool call as the protocol hands it to the transport; isError marks a refusal. */
interface McpToolOutput {
  readonly content: string
  readonly isError?: boolean
}

/** Inputs of the protocol: the advertised tools and the single call path into the core. */
interface McpProtocolOptions {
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

/** The transport surface the stdio loop drives. */
interface McpProtocol {
  /**
   * Handles one framed line. Resolves to one serialized response (without its
   * newline) or undefined when nothing is owed, as for notifications and blank
   * lines. Responses may complete out of order; each carries its request id.
   */
  readonly handle: (line: FramedLine, signal: AbortSignal) => Promise<string | undefined>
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
    handle: (line, signal) => {
      if (line.kind === "oversize" || exceedsLineCap(line.text)) {
        const message = `message exceeds ${MAX_MCP_LINE_BYTES} bytes`
        return Promise.resolve(errorLine(null, JSON_RPC_ERRORS.invalidRequest, message))
      }
      const parsed = parseLine(line.text)
      if (parsed.kind === "reply") {
        return Promise.resolve(parsed.text)
      }
      if (parsed.kind === "silent") {
        return Promise.resolve(undefined)
      }
      return respond(session, parsed.request, signal)
    },
  }
}

/**
 * Serves MCP over newline-delimited input until the input ends or `signal` aborts,
 * writing each response as soon as its request resolves. Responses still in flight
 * when input ends are awaited before the loop returns.
 */
async function serveMcp(
  input: AsyncIterable<string>,
  output: (line: string) => void,
  signal: AbortSignal,
  router: McpRouter,
): Promise<void> {
  const protocol = createMcpProtocol({
    serverInfo: ENGINE_SERVER_INFO,
    tools: router.list(),
    callTool: async (name, args) => {
      const result = await router.call(name, args)
      const [{ text }] = result.content
      return { content: text, isError: result.isError }
    },
  })
  const pending = new Set<Promise<void>>()
  let failure: { readonly error: unknown } | undefined
  for await (const line of input) {
    if (signal.aborted) {
      break
    }
    const task: Promise<void> = protocol
      .handle({ kind: "line", text: line }, signal)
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
async function respond(
  session: ProtocolSession,
  request: ParsedRequest,
  signal: AbortSignal,
): Promise<string> {
  const { id, method, params } = request
  const outcome = await dispatch(session, method, params, signal)
  if ("result" in outcome) {
    return serialize({ jsonrpc: "2.0", id, result: outcome.result })
  }
  return errorLine(id, outcome.code, outcome.message)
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
  const { name } = params
  if (!session.definitions.has(name)) {
    return { result: toolResult(`unknown tool: ${name}`, true) }
  }
  let input: unknown = params.arguments
  if (input === undefined) {
    input = {}
  }
  if (!isPlainObject(input)) {
    return { result: toolResult("tool arguments must be a JSON object", true) }
  }
  try {
    const output = await session.callTool(name, input, signal)
    return { result: toolResult(output.content, output.isError === true) }
  } catch (error) {
    return { result: toolResult(errorMessage(error), true) }
  }
}

/** The client's revision when this server speaks it, otherwise the newest revision it speaks. */
function negotiateProtocolVersion(requested: string): string {
  if ((MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested
  }
  return MCP_PROTOCOL_VERSIONS[0]
}

/** The result envelope tools/call returns: one text block and the refusal flag. */
function toolResult(text: string, isError: boolean): McpToolCallResult {
  return { content: [{ type: "text", text }], isError }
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
  type McpToolOutput,
  serveMcp,
}
