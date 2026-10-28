/**
 * Shared interface of the Claude Code engine. Slices replace the
 * `not implemented` bodies; signatures here are the parallel-work contract and
 * must not change without updating every slice that codes against them.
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

/** The execution field the core's tools and SessionApi read the session id from; the core names it so. */
export const SESSION_ID_FIELD = "sessionID"

/** JSON-RPC 2.0 message shapes the hand-rolled MCP stdio transport reads and writes. */
export type JsonRpcId = string | number | null
export interface JsonRpcRequest {
  readonly jsonrpc: "2.0"
  readonly id?: JsonRpcId
  readonly method: string
  readonly params?: unknown
}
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

/** Permission key of a core tool mapped to the model-facing MCP name. */
export type ClaudePermissionName = (typeof MAKINA_PERMISSIONS)[keyof typeof MAKINA_PERMISSIONS]

/** Engine configuration read from the launch environment and injected for tests. */
export interface ClaudeEngineConfig {
  /** CLAUDE_PROJECT_DIR: the launch directory, not the git root. */
  readonly projectDir: string
  /** CLAUDE_CODE_SESSION_ID of the main session, or undefined when Claude did not provide one. */
  readonly sessionId: string | undefined
  /** Bridge credential the mod reads from <plugin root>/BRIDGE_TOKEN_RELATIVE_PATH; never sent to the model. */
  readonly bridgeToken: string
  /** Optional setup options forwarded to startMakina (autoResumeLockWait, log). */
  readonly setup?: MakinaSetupOptions
}

/** Factory signature: builds the MakinaHost that startMakina consumes for one Claude session. */
export type CreateClaudeHost = (config: ClaudeEngineConfig) => MakinaHost

/** Maps one core tool to its MCP definition (name prefix, schema and description carried over). */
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

/** Server lifecycle: MCP stdio loop plus startMakina load and unload. */
export interface ClaudeServerLifecycle {
  /** Serves JSON-RPC lines until stdin closes or a signal aborts; resolves after the unload drained. */
  run: (
    input: AsyncIterable<string>,
    output: (line: string) => void,
    signal: AbortSignal,
  ) => Promise<void>
  /** Idempotent unload, shared by stdin close, SIGINT and transport close. */
  unload: () => Promise<void>
}

/** Starts the lifecycle: loads startMakina, registers tools then commands, and returns the unload owner. */
export type StartClaudeServer = (
  config: ClaudeEngineConfig,
  queue: BridgeQueue,
) => Promise<ClaudeServerLifecycle>
