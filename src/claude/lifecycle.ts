/**
 * Server lifecycle of the Claude Code engine: one startMakina load per MCP server
 * process, the token-checked bridge and core tool router, and one idempotent unload
 * shared by stdin close, SIGINT and transport close.
 */

import { timingSafeEqual } from "node:crypto"
import { disposeInOrder, failAfterCleanup } from "../dispose.ts"
import { errorMessage, isRefusal } from "../errorMessage.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { ignoreRejection, noop } from "../noop.ts"
import { type MakinaCommand, type MakinaHost, type MakinaTool, startMakina } from "../plugin.ts"
import { isPlainRecord } from "../record.ts"
import {
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_TOOL_NAMES,
  type BridgeRefusalReason,
  type BridgeToolName,
  type HostCommandEntry,
  type HostPollResult,
  type HostReplyResult,
  type HostStatusResult,
  parseHostPollArguments,
  parseHostReplyArguments,
} from "./bridgeProtocol.ts"
import type {
  BridgeQueue,
  ClaudeEngineConfig,
  ClaudeServerLifecycle,
  CommandRegistry,
  CreateClaudeHost,
  McpToolCallResult,
  McpToolDefinition,
} from "./contract.ts"

/** Owner named in the aggregated failure of server startup or unload cleanup. */
const SERVER_CLEANUP_LABEL = "claude server"
/** Refusal text when a bridge call presents no token or a wrong one. */
const UNAUTHORIZED_MESSAGE = "bridge token missing or wrong"
/** Refusal text of a core tool call made before the host reported a session id. */
const NO_SESSION_MESSAGE = "refused: no Claude Code session id for this tool call"

/** One tools/list and tools/call router the JSON-RPC loop serves. */
interface McpToolRouter {
  readonly list: () => readonly McpToolDefinition[]
  readonly call: (name: string, args: unknown) => Promise<McpToolCallResult>
}

/** Everything a server lifecycle needs beyond the config and the bridge queue. */
interface ClaudeServerDeps {
  readonly createHost: CreateClaudeHost
  /** The MCP stdio loop: serves JSON-RPC lines through `router` until input ends or `signal` aborts. */
  readonly serve: (
    input: AsyncIterable<string>,
    output: (line: string) => void,
    signal: AbortSignal,
    router: McpToolRouter,
  ) => Promise<void>
}

/** The state a bridge tool call reads: the credential, the queue and the command registry. */
interface BridgeContext {
  readonly token: string
  readonly queue: BridgeQueue
  readonly commands: CommandRegistry
}

/** The state a core tool call reads: the installed tools and this session's id and signal. */
interface CoreSession {
  readonly tools: ReadonlyMap<string, MakinaTool>
  readonly sessionId: string | undefined
  readonly signal: AbortSignal
}

/** One bridge tool's definition; every bridge call carries the bridge token. */
function bridgeTool(
  name: BridgeToolName,
  properties: Record<string, unknown>,
  required: readonly string[],
): McpToolDefinition {
  const inputSchema = {
    type: "object",
    properties: { ...properties, token: { type: "string" } },
    required: [...required, "token"],
    additionalProperties: false,
  }
  return {
    name,
    description: `Internal bridge for the Makina mod: ${name}. Never call.`,
    inputSchema,
  }
}

/** Definitions of the bridge tools tools/list advertises; the model must never call them. */
const BRIDGE_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  bridgeTool(
    "host_poll",
    {
      waitMs: { type: "integer", minimum: 0, maximum: BRIDGE_POLL_WAIT_MS },
      loopId: { type: "string" },
    },
    ["waitMs", "loopId"],
  ),
  bridgeTool("host_reply", { id: { type: "string" }, payload: {} }, ["id", "payload"]),
  bridgeTool("host_status", {}, []),
]

/** Command registry that refuses a duplicate before storing anything and never drops a command. */
function createCommandRegistry(): CommandRegistry {
  const entries: HostCommandEntry[] = []
  return {
    register(commands: readonly MakinaCommand[]): void {
      const names = new Set(entries.map((entry) => entry.name))
      const taken = commands.find((command) => names.has(command.name))
      if (taken) {
        throw new Error(`command ${taken.name} is already registered`)
      }
      for (const command of commands) {
        entries.push({ name: command.name, description: command.description })
      }
    },
    list: () => entries.map((entry) => ({ ...entry })),
  }
}

/** Constant-time check that the untrusted arguments carry exactly the bridge token. */
function tokenMatches(args: unknown, expected: string): boolean {
  if (!isPlainRecord(args) || typeof args.token !== "string") {
    return false
  }
  const given = new TextEncoder().encode(args.token)
  const want = new TextEncoder().encode(expected)
  return given.length === want.length && timingSafeEqual(given, want)
}

/** An ok:false bridge result; no queue state is touched when a call is refused. */
function refused(reason: BridgeRefusalReason, message: string) {
  return { ok: false as const, reason, message }
}

/** Runs one bridge call; the token is checked before any argument is parsed or state read. */
function bridgeResult(
  context: BridgeContext,
  name: BridgeToolName,
  args: unknown,
): HostPollResult | HostReplyResult | HostStatusResult | Promise<HostPollResult> {
  if (!tokenMatches(args, context.token)) {
    return refused("unauthorized", UNAUTHORIZED_MESSAGE)
  }
  if (name === "host_status") {
    return context.queue.status(context.commands.list())
  }
  if (name === "host_poll") {
    const parsed = parseHostPollArguments(args)
    if ("refusal" in parsed) {
      return refused(parsed.refusal, `host_poll arguments refused: ${parsed.refusal}`)
    }
    return context.queue.poll({ waitMs: parsed.waitMs, loopId: parsed.loopId })
  }
  const parsed = parseHostReplyArguments(args)
  if ("refusal" in parsed) {
    return refused(parsed.refusal, `host_reply arguments refused: ${parsed.refusal}`)
  }
  return context.queue.reply({ id: parsed.id, payload: parsed.payload })
}

/** An MCP error result that names the failure without throwing into the JSON-RPC loop. */
function toolFailure(message: string): McpToolCallResult {
  return { content: [{ type: "text", text: message }], isError: true }
}

/** Runs one core tool with this session's id and signal; a thrown failure becomes an isError result. */
async function callCoreTool(
  session: CoreSession,
  name: string,
  args: unknown,
): Promise<McpToolCallResult> {
  const tool = session.tools.get(name)
  if (!tool) {
    return toolFailure(`unknown tool ${name}`)
  }
  if (session.sessionId === undefined) {
    return toolFailure(NO_SESSION_MESSAGE)
  }
  try {
    const result = await tool.execute(args, {
      sessionID: session.sessionId,
      signal: session.signal,
    })
    return { content: [{ type: "text", text: result.content }], isError: isRefusal(result.content) }
  } catch (error) {
    return toolFailure(`${name} failed: ${errorMessage(error)}`)
  }
}

/** Routes one tools/call: a bridge tool answers as MCP text, a refusal as isError, never a throw. */
async function routeCall(
  bridge: BridgeContext,
  session: CoreSession,
  name: string,
  args: unknown,
): Promise<McpToolCallResult> {
  if (!(BRIDGE_TOOL_NAMES as readonly string[]).includes(name)) {
    return callCoreTool(session, name, args)
  }
  const result = await bridgeResult(bridge, name as BridgeToolName, args)
  return { content: [{ type: "text", text: JSON.stringify(result) }], isError: !result.ok }
}

/**
 * Host wrapper that records every tool and command the core registers before
 * forwarding it, so nothing the core installs is dropped or invisible to the router.
 * A duplicate tool name is refused before the host is called.
 */
function recordingHost(
  host: MakinaHost,
  tools: Map<string, MakinaTool>,
  commands: CommandRegistry,
): MakinaHost {
  return {
    ...host,
    registerTools: async (definitions) => {
      const names = definitions.map((tool) => tool.name)
      const repeated = names.find((name, index) => tools.has(name) || names.indexOf(name) !== index)
      if (repeated !== undefined) {
        throw new Error(`tool ${repeated} is already registered`)
      }
      const installed = await host.registerTools(definitions)
      for (const tool of definitions) {
        tools.set(tool.name, tool)
      }
      return installed
    },
    registerCommands: (definitions) => {
      commands.register(definitions)
      return host.registerCommands(definitions)
    },
  }
}

/**
 * Load Makina for one Claude Code session and return its lifecycle. A successor
 * for a project directory waits for that directory's unloaded predecessor to
 * finish draining before it builds its host. A failed startup releases the queue.
 */
async function startClaudeServer(
  config: ClaudeEngineConfig,
  queue: BridgeQueue,
  deps: ClaudeServerDeps,
): Promise<ClaudeServerLifecycle> {
  // Drain promises of unloaded instances per project directory, shared across reloads.
  const drains = reloadSafeRegistry("claude-server-drains", () => new Map<string, Promise<void>>())
  await drains.get(config.projectDir)
  const commands = createCommandRegistry()
  const tools = new Map<string, MakinaTool>()
  let unloadMakina: () => Promise<void>
  try {
    unloadMakina = await startMakina(
      recordingHost(deps.createHost(config), tools, commands),
      config.setup,
    )
  } catch (error) {
    return failAfterCleanup(error, [() => queue.close()], SERVER_CLEANUP_LABEL)
  }
  const bridge: BridgeContext = { token: config.bridgeToken, queue, commands }
  const routerFor = (signal: AbortSignal): McpToolRouter => {
    const session: CoreSession = { tools, sessionId: config.sessionId, signal }
    return {
      list: () => [...BRIDGE_TOOL_DEFINITIONS, ...[...tools.values()].map(coreDefinition)],
      call: (name, args) => routeCall(bridge, session, name, args),
    }
  }
  // Unload order mirrors plugin.ts: lifetime end, abort, settle, planning, repairs, drain and
  // sessions last (inside unloadMakina); the bridge queue closes last, after the drain's reports.
  let unloading: Promise<void> | undefined
  const unload = (): Promise<void> => {
    if (unloading === undefined) {
      unloading = disposeInOrder([() => unloadMakina(), () => queue.close()], SERVER_CLEANUP_LABEL)
      drains.set(config.projectDir, unloading.then(noop, noop))
    }
    return unloading
  }
  return {
    run: async (input, output, signal) => {
      const onAbort = (): void => ignoreRejection(unload())
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener("abort", onAbort, { once: true })
      }
      try {
        await deps.serve(input, output, signal, routerFor(signal))
      } catch (error) {
        return failAfterCleanup(error, [unload], SERVER_CLEANUP_LABEL)
      } finally {
        signal.removeEventListener("abort", onAbort)
      }
      await unload()
    },
    unload,
  }
}

/** The tools/list entry of one installed core tool. */
function coreDefinition(tool: MakinaTool): McpToolDefinition {
  return { name: tool.name, description: tool.description, inputSchema: tool.input }
}

export type { McpToolRouter }
export {
  BRIDGE_TOOL_DEFINITIONS,
  callCoreTool,
  createCommandRegistry,
  recordingHost,
  routeCall,
  startClaudeServer,
}
