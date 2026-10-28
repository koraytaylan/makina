/**
 * Shared interface of the Claude Code engine. Every slice codes against these
 * signatures, so they change only together with their callers.
 */

import type { MAKINA_PERMISSIONS } from "../permissions.ts"
import type { MakinaCommand, MakinaHost, MakinaSetupOptions, MakinaTool } from "../plugin.ts"
import type {
  HostCommandEntry,
  HostPollResult,
  HostReplyResult,
  HostRequestKind,
  HostStatusResult,
} from "./bridgeProtocol.ts"
import type { FramedLine } from "./mcpMessages.ts"

/**
 * Longest UTF-8 line the transport accepts; a longer line is refused before it is parsed. A request id
 * the protocol accepts always fits in one line, so the id scanner reads ids up to this bound.
 */
export const MAX_MCP_LINE_BYTES = 1_048_576

/** The execution field the core's tools and SessionApi read the session id from; the core names it so. */
export const SESSION_ID_FIELD = "sessionID"

export type JsonRpcId = string | number | null

/** Whether a value is a JSON-RPC id: a string, a finite number or null. */
export function isJsonRpcId(value: unknown): value is JsonRpcId {
  if (typeof value === "number") {
    // JSON.parse rounds integers past 2^53, so such an id would be echoed as a different one.
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
  }
  return value === null || typeof value === "string"
}
/** JSON-RPC 2.0 response shape the hand-rolled MCP stdio transport writes. */
export interface JsonRpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: JsonRpcId
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

/** One MCP tool as tools/list advertises it. */
export interface McpToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

/** Result of one tools/call, always MCP content text, never a JSON-RPC throw for a refusal. */
export interface McpToolCallResult {
  readonly content: readonly [{ readonly type: "text"; readonly text: string }]
  readonly isError: boolean
}

/**
 * Refuses a batch that repeats a name, or whose name is already in `existing`, before any entry of
 * the batch is stored; `kind` names the entries in the refusal.
 */
export function assertUniqueNames(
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
export function mcpTextResult(text: string, isError: boolean): McpToolCallResult {
  return { content: [{ type: "text", text }], isError }
}

/** Permission key of a core tool mapped to the model-facing MCP name. */
export type ClaudePermissionName = (typeof MAKINA_PERMISSIONS)[keyof typeof MAKINA_PERMISSIONS]

/** Engine configuration read from the launch environment and injected for tests. */
export interface ClaudeEngineConfig {
  /** CLAUDE_PROJECT_DIR: the launch directory, not the git root. */
  readonly projectDir: string
  /** CLAUDE_CODE_SESSION_ID of the main session, or undefined when Claude did not provide one. */
  readonly sessionId: string | undefined
  /**
   * Bridge credential the engine wrote for the mod to read. The model runs as the same
   * user and can read that file too, so the mod's tool.call deny on bridge tools is the gate.
   */
  readonly bridgeToken: string
  /** Optional setup options forwarded to startMakina (autoResumeLockWait, log). */
  readonly setup?: MakinaSetupOptions
}

/** Tools and commands one engine host installed, plus the host the core consumes. */
export interface ClaudeHostParts {
  /** The core's view of this engine, passed to startMakina. */
  readonly host: MakinaHost
  /** Tools installed through registerTools, in registration order; the router lists and calls these. */
  readonly tools: () => readonly MakinaTool[]
  /** Commands the core registered, held for Phase 4 and listed by host_status. */
  readonly commands: CommandRegistry
}

/** Factory signature: builds the host parts that startMakina consumes for one Claude session. */
export type CreateClaudeHost = (config: ClaudeEngineConfig) => ClaudeHostParts

/** Maps one core tool to its MCP definition (name, schema and description carried over). */
export type ToMcpTool = (tool: MakinaTool) => McpToolDefinition

/** Maps a core permission name to the model-facing MCP tool name. */
export type McpToolNameOf = (permission: ClaudePermissionName) => string

/** Bridge queue owned by the engine; process-wide state lives in reloadSafeRegistry. */
export interface BridgeQueue {
  /** Enqueues one request and resolves to the mod's reply payload; bounded by HOST_REQUEST_TIMEOUT_MS. */
  enqueue: (kind: HostRequestKind, payload: unknown) => Promise<unknown>
  /** Long-poll slice behind host_poll; resolves within waitMs. */
  poll: (args: { readonly waitMs: number; readonly loopId: string }) => Promise<HostPollResult>
  /** Acks one queued id; refuses unknown, cancelled and oversize replies. */
  reply: (args: { readonly id: string; readonly payload: unknown }) => HostReplyResult
  /** Snapshot for host_status. */
  status: (commands: readonly HostCommandEntry[]) => HostStatusResult
  /** Unload: resolves the held poll, rejects unacked enqueues with "closed", discards the queue. */
  close: () => Promise<void>
}

/** Creates a queue whose boot nonce is random per server process. */
export type CreateBridgeQueue = (random: () => string) => BridgeQueue

/** Registry for commands registered by the core until Phase 4 consumes them. */
export interface CommandRegistry {
  /** Stores commands; a duplicate name is refused, never overwritten or dropped. */
  register: (commands: readonly MakinaCommand[]) => void
  /** Entries exposed over host_status. */
  list: () => readonly HostCommandEntry[]
}

/**
 * Writes one framed reply line. A write that fails after this call returns reports through
 * `onFailure`, since a closed client pipe raises its error asynchronously.
 */
export type LineWriter = (line: string, onFailure: (error: unknown) => void) => void

/** Server lifecycle: MCP stdio loop plus startMakina load and unload. */
export interface ClaudeServerLifecycle {
  /**
   * Serves framed input lines until the input ends or `signal` aborts; either one starts the
   * unload, which closes held polls and aborts runs. Resolves after the unload drained.
   */
  run: (input: AsyncIterable<FramedLine>, output: LineWriter, signal: AbortSignal) => Promise<void>
  /** Idempotent unload, shared by input end, SIGINT and transport close. */
  unload: () => Promise<void>
}
