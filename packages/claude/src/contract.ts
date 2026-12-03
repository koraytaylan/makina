/**
 * Shared interface of the Claude Code engine. Every slice codes against these
 * signatures, so they change only together with their callers.
 */

import type { MakinaCommand, MakinaHost, MakinaTool } from "@makina/core/pluginContract.ts"
import type {
  BridgeCallName,
  BridgeCallResult,
  HostHelloResult,
  HostReplyResult,
  ReplyRequest,
} from "./bridgeProtocol.ts"
import type { QueueSubscriber } from "./bridgeQueueState.ts"
import type { FramedLine } from "./mcpMessages.ts"

/**
 * Longest UTF-8 line the transport accepts; a longer line is refused before it is parsed. A request id
 * the protocol accepts always fits in one line, so the id scanner reads ids up to this bound.
 */
const MAX_MCP_LINE_BYTES = 1_048_576

/** The execution field the core's tools and SessionApi read the session id from; the core names it so. */
const SESSION_ID_FIELD = "sessionID"

type JsonRpcId = string | number | null

/** Whether a value is a JSON-RPC id: a string, a finite number or null. */
function isJsonRpcId(value: unknown): value is JsonRpcId {
  if (typeof value === "number") {
    // JSON.parse rounds integers past 2^53, so such an id would be echoed as a different one.
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
  }
  return value === null || typeof value === "string"
}
/** JSON-RPC 2.0 response shape the hand-rolled MCP stdio transport writes. */
interface JsonRpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: JsonRpcId
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

/** One MCP tool as tools/list advertises it. */
interface McpToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

/** Result of one tools/call, always MCP content text, never a JSON-RPC throw for a refusal. */
interface McpToolCallResult {
  readonly content: readonly [{ readonly type: "text"; readonly text: string }]
  readonly isError: boolean
}

/**
 * Refuses a batch that repeats a name, or whose name is already in `existing`, before any entry of
 * the batch is stored; `kind` names the entries in the refusal.
 */
function assertUniqueNames(
  kind: string,
  existing: ReadonlySet<string>,
  incoming: readonly string[],
): void {
  const seen = new Set<string>()
  for (const name of incoming) {
    if (existing.has(name) || seen.has(name)) {
      throw new Error(`${kind} ${name} is already registered`)
    }
    seen.add(name)
  }
}

/** Builds the MCP text result every tool answer uses; isError marks a refusal or failure. */
function mcpTextResult(text: string, isError: boolean): McpToolCallResult {
  return { content: [{ type: "text", text }], isError }
}

/** Engine configuration read from the launch environment and injected for tests. */
interface ClaudeEngineConfig {
  /** CLAUDE_PROJECT_DIR: the launch directory, not the git root. */
  readonly projectDir: string
  /** CLAUDE_CODE_SESSION_ID of the main session, or undefined when Claude did not provide one. */
  readonly sessionId: string | undefined
  /** Where this engine's server listens and keeps its credential: what host_hello answers the mod. */
  readonly endpoint: Omit<HostHelloResult, "ok">
}

/** Tools and commands one engine host installed, plus the host the core consumes. */
interface ClaudeHostParts {
  /** The core's view of this engine, passed to startMakina. */
  readonly host: MakinaHost
  /** Tools installed through registerTools, in registration order; the router lists and calls these. */
  readonly tools: () => readonly MakinaTool[]
  /** Commands the core registered on this engine; the mod does not register them. */
  readonly commands: CommandRegistry
}

/** Factory signature: builds the host parts that startMakina consumes for one Claude session. */
type CreateClaudeHost = (config: ClaudeEngineConfig) => ClaudeHostParts

/** Maps one core tool to its MCP definition (name, schema and description carried over). */
type ToMcpTool = (tool: MakinaTool) => McpToolDefinition

/** Bridge queue owned by the engine; process-wide state lives in reloadSafeRegistry. */
interface BridgeQueue {
  /** Attaches the mod's end of the queue and returns its detach; see bridgeQueue.ts. */
  subscribe: (subscriber: QueueSubscriber) => () => void
  /** Acks one queued id; refuses a closed queue or an unknown id. The server validates the body first. */
  reply: (args: ReplyRequest) => HostReplyResult
  /** Unload: ends the subscription and discards the queue. */
  close: () => Promise<void>
}

/** A command the core registered on the engine, by its name and description. */
interface CommandEntry {
  readonly name: string
  readonly description: string
}

/** Registry for the commands the core registers on the Claude Code engine. */
interface CommandRegistry {
  /** Stores commands; a duplicate name is refused, never overwritten or dropped. */
  register: (commands: readonly MakinaCommand[]) => void
  /** The stored commands' names and descriptions, in registration order. */
  list: () => readonly CommandEntry[]
  /** The stored command of `name`, which a mod command may run on the core's behalf; undefined when none. */
  find: (name: string) => MakinaCommand | undefined
}

/**
 * Writes one framed reply line. A write that fails after this call returns reports through
 * `onFailure`, since a closed client pipe raises its error asynchronously.
 */
type LineWriter = (line: string, onFailure: (error: unknown) => void) => void

/** One loaded engine: what its server serves it through, and its one unload. */
interface ClaudeServerLifecycle {
  /**
   * Serves one MCP connection's framed lines until its input ends or `signal` aborts. Either one aborts
   * the core calls that connection has in flight; the engine stays loaded for the next connection.
   */
  serve: (
    input: AsyncIterable<FramedLine>,
    output: LineWriter,
    signal: AbortSignal,
  ) => Promise<void>
  /** Answers one bridge call of the mod; the caller has checked its credential, its body is untrusted. */
  bridgeCall: (name: BridgeCallName, body: unknown) => Promise<BridgeCallResult>
  /** Attaches the mod's end of the bridge queue and returns its detach. */
  subscribe: BridgeQueue["subscribe"]
  /** Unloads the engine once, in order; later calls share that unload. */
  unload: () => Promise<void>
}

export type {
  BridgeQueue,
  ClaudeEngineConfig,
  ClaudeHostParts,
  ClaudeServerLifecycle,
  CommandRegistry,
  CreateClaudeHost,
  JsonRpcId,
  JsonRpcResponse,
  LineWriter,
  McpToolCallResult,
  McpToolDefinition,
  ToMcpTool,
}
export { assertUniqueNames, isJsonRpcId, MAX_MCP_LINE_BYTES, mcpTextResult, SESSION_ID_FIELD }
