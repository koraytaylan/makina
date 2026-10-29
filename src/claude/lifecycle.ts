/**
 * Server lifecycle of the Claude Code engine: one startMakina load per MCP server
 * process, the token-checked bridge and core tool router, and one idempotent unload
 * shared by input end, the stop signal and a failed reply write.
 */

import { timingSafeEqual } from "node:crypto"
import { disposeInOrder, failAfterCleanup } from "../dispose.ts"
import { asRefusal, errorMessage, isRefusal } from "../errorMessage.ts"
import { parseJsonText } from "../jsonSpans.ts"
import { ignoreRejection } from "../noop.ts"
import { type MakinaTool, startMakina } from "../plugin.ts"
import { isPlainRecord } from "../record.ts"
import { parseHostPollArguments, parseHostReplyArguments } from "./bridgeArguments.ts"
import {
  BRIDGE_POLL_TOOL,
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_REPLY_TOOL,
  BRIDGE_STATUS_TOOL,
  type BridgeRefusalReason,
  type BridgeToolName,
  bridgeRefusal,
  type HostPollResult,
  type HostReplyResult,
  type HostStatusResult,
  isBridgeToolName,
} from "./bridgeProtocol.ts"
import { type CallAdmission, createCallAdmission } from "./callAdmission.ts"
import {
  type BridgeQueue,
  type ClaudeEngineConfig,
  type ClaudeHostParts,
  type ClaudeServerLifecycle,
  type CommandRegistry,
  type CreateClaudeHost,
  type McpToolCallResult,
  type McpToolDefinition,
  mcpTextResult,
  SESSION_ID_FIELD,
} from "./contract.ts"
import type { McpRouter } from "./mcpProtocol.ts"
import type { serveMcp } from "./mcpServe.ts"
import { untilStopped } from "./stopInput.ts"
import { toMcpTool } from "./toolMapping.ts"

/** Owner named in the aggregated failure of server startup or unload cleanup. */
const SERVER_CLEANUP_LABEL = "claude server"
/** Refusal text when a bridge call presents no token or a wrong one. */
const UNAUTHORIZED_MESSAGE = "bridge token missing or wrong"
/** Refusal text of a core tool call made before the host reported a session id. */
const NO_SESSION_MESSAGE = "no Claude Code session id for this tool call"
/** Refusal text of a call whose lane is at its in-flight limit; the caller retries once one settles. */
const LANE_FULL_MESSAGE = "too many calls to this tool are in flight; retry once one settles"

/** Everything a server lifecycle needs beyond the config and the bridge queue. */
interface ClaudeServerDeps {
  readonly createHost: CreateClaudeHost
  /** The MCP stdio loop; it serves framed lines through the router until input ends or the signal aborts. */
  readonly serve: typeof serveMcp
}

/** The state a bridge tool call reads: the credential, the queue and the command registry. */
interface BridgeContext {
  readonly token: string
  readonly queue: BridgeQueue
  readonly commands: CommandRegistry
}

/** The state a core tool call reads: the installed tools and this session's id and signal. */
interface CoreSession {
  readonly tools: () => readonly MakinaTool[]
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
    BRIDGE_POLL_TOOL,
    {
      waitMs: { type: "integer", minimum: 0, maximum: BRIDGE_POLL_WAIT_MS },
      loopId: { type: "string" },
    },
    ["waitMs", "loopId"],
  ),
  bridgeTool(BRIDGE_REPLY_TOOL, { id: { type: "string" }, payload: {} }, ["id", "payload"]),
  bridgeTool(BRIDGE_STATUS_TOOL, {}, []),
]

/** Constant-time check that the untrusted arguments carry exactly the bridge token. */
function tokenMatches(args: unknown, expected: string): boolean {
  if (!isPlainRecord(args) || typeof args.token !== "string") {
    return false
  }
  const given = new TextEncoder().encode(args.token)
  const want = new TextEncoder().encode(expected)
  return given.length === want.length && timingSafeEqual(given, want)
}

/** The refusal of a bridge call whose arguments did not parse, named for the tool it reached. */
function parsedRefusal(name: BridgeToolName, reason: BridgeRefusalReason): HostPollResult {
  return bridgeRefusal(reason, asRefusal(`${name} arguments ${reason}`))
}

/** Runs one bridge call; the token is checked before any argument is parsed or state read. */
function bridgeResult(
  context: BridgeContext,
  name: BridgeToolName,
  args: unknown,
  cancel: AbortSignal,
): HostPollResult | HostReplyResult | HostStatusResult | Promise<HostPollResult> {
  if (!tokenMatches(args, context.token)) {
    return bridgeRefusal("unauthorized", UNAUTHORIZED_MESSAGE)
  }
  if (name === BRIDGE_STATUS_TOOL) {
    return context.queue.status(context.commands.list())
  }
  if (name === BRIDGE_POLL_TOOL) {
    const parsed = parseHostPollArguments(args)
    if ("refusal" in parsed) {
      return parsedRefusal(name, parsed.refusal)
    }
    return context.queue.poll({ waitMs: parsed.waitMs, loopId: parsed.loopId }, cancel)
  }
  const parsed = parseHostReplyArguments(args)
  if ("refusal" in parsed) {
    return parsedRefusal(name, parsed.refusal)
  }
  return context.queue.reply({ id: parsed.id, payload: parsed.payload })
}

/** Whether a core tool result is a refusal: a refused: text, or a framed result whose ok is false. */
function isRefusedOutcome(content: string): boolean {
  if (isRefusal(content)) {
    return true
  }
  const framed = parseJsonText(content)
  return isPlainRecord(framed) && framed.ok === false
}

/** Runs one core tool with this session's id and signal; a thrown failure becomes an isError result. */
async function callCoreTool(
  session: CoreSession,
  name: string,
  args: unknown,
): Promise<McpToolCallResult> {
  const tool = session.tools().find((candidate) => candidate.name === name)
  if (tool === undefined) {
    return mcpTextResult(`unknown tool ${name}`, true)
  }
  if (session.sessionId === undefined) {
    return mcpTextResult(asRefusal(NO_SESSION_MESSAGE), true)
  }
  try {
    const result = await tool.execute(args, {
      [SESSION_ID_FIELD]: session.sessionId,
      signal: session.signal,
    })
    return mcpTextResult(result.content, result.failed === true || isRefusedOutcome(result.content))
  } catch (error) {
    return mcpTextResult(`${name} failed: ${errorMessage(error)}`, true)
  }
}

/** Routes one tools/call: a bridge tool answers with its JSON result, a core tool with its framed result. */
async function routeCall(
  bridge: BridgeContext,
  session: CoreSession,
  call: { readonly name: string; readonly args: unknown; readonly cancel: AbortSignal },
): Promise<McpToolCallResult> {
  if (!isBridgeToolName(call.name)) {
    return callCoreTool(session, call.name, call.args)
  }
  const result = await bridgeResult(bridge, call.name, call.args, call.cancel)
  return mcpTextResult(JSON.stringify(result), !result.ok)
}

/** The state a server's router reads: its config, host parts, bridge context and call admission. */
interface RouterContext {
  readonly config: ClaudeEngineConfig
  readonly parts: ClaudeHostParts
  readonly bridge: BridgeContext
  readonly admission: CallAdmission
}

/**
 * The refusal of a call whose lane is full. A bridge tool answers the bridge refusal shape the mod
 * parses, so a full lane retries with backoff; any other tool answers plain MCP text.
 */
function laneFullResult(name: string): McpToolCallResult {
  if (isBridgeToolName(name)) {
    return mcpTextResult(JSON.stringify(bridgeRefusal("lane-full", LANE_FULL_MESSAGE)), true)
  }
  return mcpTextResult(asRefusal(LANE_FULL_MESSAGE), true)
}

/**
 * The router one stdio loop serves through. A core call stops when the engine stops or the client
 * cancels that call, whichever comes first; a call whose lane is full is refused at once, so
 * reading the input never waits on it.
 */
function serverRouter(context: RouterContext, stop: AbortSignal): McpRouter {
  const { config, parts, bridge, admission } = context
  return {
    list: () => [...BRIDGE_TOOL_DEFINITIONS, ...parts.tools().map(toMcpTool)],
    call: async (name, args, cancel) => {
      const release = admission.admit(name)
      if (release === undefined) {
        return laneFullResult(name)
      }
      const session: CoreSession = {
        tools: parts.tools,
        sessionId: config.sessionId,
        signal: AbortSignal.any([stop, cancel]),
      }
      try {
        return await routeCall(bridge, session, { name, args, cancel })
      } finally {
        release()
      }
    },
  }
}

/**
 * Load Makina for one Claude Code session and return its lifecycle. Each session runs its own
 * engine process, so a successor waits on the run lock, not on a predecessor's drain. A failed
 * startup releases the queue.
 */
async function startClaudeServer(
  config: ClaudeEngineConfig,
  queue: BridgeQueue,
  deps: ClaudeServerDeps,
): Promise<ClaudeServerLifecycle> {
  let parts: ClaudeHostParts
  let unloadMakina: () => Promise<void>
  try {
    parts = deps.createHost(config)
    unloadMakina = await startMakina(parts.host)
  } catch (error) {
    return failAfterCleanup(error, [() => queue.close()], SERVER_CLEANUP_LABEL)
  }
  const bridge: BridgeContext = { token: config.bridgeToken, queue, commands: parts.commands }
  const context: RouterContext = { config, parts, bridge, admission: createCallAdmission() }
  // Unload order mirrors plugin.ts: lifetime end, abort, settle, planning, repairs, drain and
  // sessions last (inside unloadMakina); the bridge queue closes last, after the drain's reports.
  let unloading: Promise<void> | undefined
  const unload = (): Promise<void> => {
    if (unloading === undefined) {
      unloading = disposeInOrder([() => unloadMakina(), () => queue.close()], SERVER_CLEANUP_LABEL)
    }
    return unloading
  }
  return {
    run: async (input, output, signal) => {
      // Input end, the signal and a failed write all abort in-flight core calls, then unload once.
      const stop = new AbortController()
      const endInput = (): void => {
        stop.abort()
        ignoreRejection(unload())
      }
      let writeFailure: { readonly error: unknown } | undefined
      const failWrite = (error: unknown): void => {
        writeFailure ??= { error }
        endInput()
      }
      const guardedOutput = (line: string): void => {
        try {
          output(line, failWrite)
        } catch (error) {
          failWrite(error)
        }
      }
      if (signal.aborted) {
        endInput()
      } else {
        signal.addEventListener("abort", endInput, { once: true })
      }
      try {
        await deps.serve(
          untilStopped(input, stop.signal, endInput),
          guardedOutput,
          stop.signal,
          serverRouter(context, stop.signal),
        )
      } catch (error) {
        return failAfterCleanup(error, [unload], SERVER_CLEANUP_LABEL)
      } finally {
        signal.removeEventListener("abort", endInput)
      }
      await unload()
      if (writeFailure !== undefined) {
        throw new Error(
          `claude server could not write a reply: ${errorMessage(writeFailure.error)}`,
        )
      }
    },
  }
}

export { BRIDGE_TOOL_DEFINITIONS, callCoreTool, routeCall, startClaudeServer }
