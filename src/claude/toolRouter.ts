/**
 * The MCP tool router of the Claude Code engine: each tools/call either answers a bridge tool from
 * the bridge queue and command registry, after the token check, or runs a core tool with the
 * session's id and signal. Each stdio loop serves through one router, and a full lane is refused at once.
 */

import { asRefusal, errorMessage, isRefusal, plainCauseText } from "../errorMessage.ts"
import { parseJsonText } from "../jsonSpans.ts"
import type { MakinaTool } from "../pluginContract.ts"
import { isPlainRecord } from "../record.ts"
import {
  parseHostCommandArguments,
  parseHostPollArguments,
  parseHostReplyArguments,
} from "./bridgeArguments.ts"
import { isBridgeToolName } from "./bridgeGuards.ts"
import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_FACTS_TOOL,
  BRIDGE_HELLO_TOOL,
  BRIDGE_POLL_TOOL,
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_REPLY_TOOL,
  BRIDGE_STATUS_TOOL,
  type BridgeRefusalReason,
  type BridgeToolName,
  bridgeRefusal,
  type HostCommandResult,
  type HostHelloResult,
  type HostPollResult,
  type HostReplyResult,
  type HostStatusResult,
  statusUnavailableLine,
} from "./bridgeProtocol.ts"
import type { CallAdmission } from "./callAdmission.ts"
import type { CommandContext } from "./commandSupport.ts"
import { runHostCommand } from "./commands.ts"
import {
  type BridgeQueue,
  type ClaudeEngineConfig,
  type ClaudeHostParts,
  type CommandRegistry,
  type McpToolCallResult,
  type McpToolDefinition,
  mcpTextResult,
  SESSION_ID_FIELD,
} from "./contract.ts"
import type { McpRouter } from "./mcpProtocol.ts"
import { PANE_TITLE } from "./paneModel.ts"
import {
  type HostFactsResult,
  type MainSessionFactsStore,
  tokenMatches,
  UNAUTHORIZED_MESSAGE,
} from "./roleRegistry.ts"
import { toMcpTool } from "./toolMapping.ts"

/** Refusal text of a core tool call made before the host reported a session id. */
const NO_SESSION_MESSAGE = "no Claude Code session id for this tool call"
/** Refusal text of a call whose lane is at its in-flight limit; the caller retries once one settles. */
const LANE_FULL_MESSAGE = "too many calls to this tool are in flight; retry once one settles"

/** The state a bridge tool call reads: the credential, the queue and the command registry. */
interface BridgeContext {
  readonly token: string
  /** The engine instance host_hello names, which picks this engine's credential file. */
  readonly instance: string
  readonly queue: BridgeQueue
  readonly commands: CommandRegistry
  /** The main session's facts the mod posts through host_facts. */
  readonly facts: MainSessionFactsStore
  /** Where a host_command runs: the directory the engine was launched in. */
  readonly command: CommandContext
  /**
   * Reads the one-line status the mod pins under the prompt, undefined when there is no run to show;
   * a rejection is answered as unavailable.
   */
  readonly readStatus: () => Promise<string | undefined>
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
    description: `Internal bridge for the ${PANE_TITLE} mod: ${name}. Never call.`,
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
  bridgeTool(BRIDGE_FACTS_TOOL, { model: { type: "string" }, effort: { type: "string" } }, [
    "model",
    "effort",
  ]),
  bridgeTool(BRIDGE_COMMAND_TOOL, { name: { type: "string" }, args: { type: "string" } }, [
    "name",
    "args",
  ]),
  // The one bridge tool without a credential: it names the file the credential is read from.
  {
    name: BRIDGE_HELLO_TOOL,
    description: `Internal bridge for the ${PANE_TITLE} mod: ${BRIDGE_HELLO_TOOL}. Never call.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
]

/** The refusal of a bridge call whose arguments did not parse, named for the tool it reached. */
function parsedRefusal(name: BridgeToolName, reason: BridgeRefusalReason): HostPollResult {
  return bridgeRefusal(reason, asRefusal(`${name} arguments ${reason}`))
}

/** Runs one host_command: its arguments are parsed, then the named command runs in the engine. */
function commandResult(context: BridgeContext, args: unknown): Promise<HostCommandResult> {
  const parsed = parseHostCommandArguments(args)
  if ("refusal" in parsed) {
    return Promise.resolve(bridgeRefusal(parsed.refusal, parsed.message))
  }
  return runHostCommand(
    { ...context.command, commands: context.commands },
    parsed.name,
    parsed.args,
  )
}

/**
 * host_status: the queue's depth and the commands the core holds, plus the status line, null when
 * there is no run to show. A status read that fails is answered with no line and the unavailable
 * text with its reason, never as a refusal, so the mod can still record what the engine could not
 * read.
 */
async function statusResult(context: BridgeContext): Promise<HostStatusResult> {
  const queued = context.queue.status(context.commands.list())
  try {
    return { ...queued, statusLine: (await context.readStatus()) ?? null }
  } catch (error) {
    return {
      ...queued,
      statusLine: null,
      unavailable: statusUnavailableLine(plainCauseText(error)),
    }
  }
}

/** Runs one bridge call; past host_hello, the token is checked before any argument is parsed or state read. */
function bridgeResult(
  context: BridgeContext,
  name: BridgeToolName,
  args: unknown,
  cancel: AbortSignal,
):
  | HostPollResult
  | HostReplyResult
  | HostFactsResult
  | HostHelloResult
  | Promise<HostPollResult>
  | Promise<HostCommandResult>
  | Promise<HostStatusResult> {
  if (name === BRIDGE_HELLO_TOOL) {
    return { ok: true, instance: context.instance }
  }
  if (!tokenMatches(args, context.token)) {
    return bridgeRefusal("unauthorized", UNAUTHORIZED_MESSAGE)
  }
  if (name === BRIDGE_STATUS_TOOL) {
    return statusResult(context)
  }
  if (name === BRIDGE_FACTS_TOOL) {
    return context.facts.record(args, context.token)
  }
  if (name === BRIDGE_COMMAND_TOOL) {
    return commandResult(context, args)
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

export {
  BRIDGE_TOOL_DEFINITIONS,
  type BridgeContext,
  callCoreTool,
  LANE_FULL_MESSAGE,
  NO_SESSION_MESSAGE,
  type RouterContext,
  routeCall,
  serverRouter,
}
