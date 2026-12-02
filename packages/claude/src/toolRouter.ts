/**
 * The MCP tool router of the Claude Code engine: each tools/call either answers a bridge tool from
 * the bridge queue and command registry, after the token check, or runs a core tool with the
 * session's id and signal. Each stdio loop serves through one router, and a full lane is refused at once.
 */

import { asRefusal, errorMessage, isRefusal } from "@makina/core/errorMessage.ts"
import { MAKINA_ROLE_CREDENTIAL_KEY } from "@makina/core/externalKeys.ts"
import { parseJsonText } from "@makina/core/jsonSpans.ts"
import type { MakinaTool } from "@makina/core/pluginContract.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import {
  parseHostCommandArguments,
  parseHostPollArguments,
  parseHostReplyArguments,
  parseHostRoleEventArguments,
} from "./bridgeArguments.ts"
import { isBridgeToolName } from "./bridgeGuards.ts"
import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_FACTS_TOOL,
  BRIDGE_HELLO_TOOL,
  BRIDGE_POLL_TOOL,
  BRIDGE_ROLE_EVENT_TOOL,
  type BridgeRefusalReason,
  type BridgeToolName,
  bridgeRefusal,
  type HostCommandResult,
  type HostHelloResult,
  type HostPollResult,
  type HostReplyResult,
  type HostRoleEventResult,
} from "./bridgeProtocol.ts"
import { BRIDGE_TOOL_DEFINITIONS } from "./bridgeToolDefinitions.ts"
import type { CallAdmission } from "./callAdmission.ts"
import type { CommandContext } from "./commandSupport.ts"
import { runHostCommand } from "./commands.ts"
import {
  type BridgeQueue,
  type ClaudeEngineConfig,
  type ClaudeHostParts,
  type CommandRegistry,
  type McpToolCallResult,
  mcpTextResult,
  SESSION_ID_FIELD,
} from "./contract.ts"
import type { McpRouter } from "./mcpProtocol.ts"
import {
  type HostFactsResult,
  type MainSessionFactsStore,
  type RoleCredentials,
  tokenMatches,
  UNAUTHORIZED_MESSAGE,
} from "./roleRegistry.ts"
import type { RoleWireEvent } from "./roleWireEvents.ts"
import { toMcpTool } from "./toolMapping.ts"

/** Refusal text of a core tool call made before the host reported a session id. */
const NO_SESSION_MESSAGE = "no Claude Code session id for this tool call"
/** Refusal text of a call whose lane is at its in-flight limit; the caller retries once one settles. */
const LANE_FULL_MESSAGE = "too many calls to this tool are in flight; retry once one settles"
/** Refusal text of a core tool call whose stamped role credential names no live role. */
const UNKNOWN_ROLE_MESSAGE = "this call carries no role credential the engine issued"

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
  /** Takes one role turn event the mod posts through host_role_event. */
  readonly roleEvent: (event: RoleWireEvent) => HostRoleEventResult
}

/** The state a core tool call reads: the installed tools and this session's id and signal. */
interface CoreSession {
  readonly tools: () => readonly MakinaTool[]
  readonly sessionId: string | undefined
  readonly signal: AbortSignal
  /** Resolves a role agent's stamped credential; absent where no call can carry one. */
  readonly roles?: RoleCredentials
}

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

/** Takes one role event: its arguments are parsed, then the event goes to the engine's role channel. */
function roleEventResult(context: BridgeContext, args: unknown): HostRoleEventResult {
  const parsed = parseHostRoleEventArguments(args)
  if ("ok" in parsed) {
    return parsed
  }
  return context.roleEvent(parsed)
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
  | HostRoleEventResult
  | Promise<HostPollResult>
  | Promise<HostCommandResult> {
  if (name === BRIDGE_HELLO_TOOL) {
    return { ok: true, instance: context.instance }
  }
  if (!tokenMatches(args, context.token)) {
    return bridgeRefusal("unauthorized", UNAUTHORIZED_MESSAGE)
  }
  if (name === BRIDGE_FACTS_TOOL) {
    return context.facts.record(args, context.token)
  }
  if (name === BRIDGE_COMMAND_TOOL) {
    return commandResult(context, args)
  }
  if (name === BRIDGE_ROLE_EVENT_TOOL) {
    return roleEventResult(context, args)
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

/**
 * The session a core call runs in and the arguments its tool sees. A call the role hook stamped runs in that role's
 * session with the stamp taken off, and any other runs in this session; undefined refuses a stamp that names no role.
 */
function callBinding(
  session: CoreSession,
  args: unknown,
): { readonly sessionId: string | undefined; readonly args: unknown } | undefined {
  if (!(isPlainRecord(args) && Object.hasOwn(args, MAKINA_ROLE_CREDENTIAL_KEY))) {
    return { sessionId: session.sessionId, args }
  }
  const { [MAKINA_ROLE_CREDENTIAL_KEY]: credential, ...input } = args
  if (typeof credential !== "string") {
    return undefined
  }
  const roleId = session.roles?.roleOf(credential)
  if (roleId === undefined) {
    return undefined
  }
  return { sessionId: roleId, args: input }
}

/** Runs one core tool in its bound session with this session's signal; a thrown failure becomes an isError result. */
async function callCoreTool(
  session: CoreSession,
  name: string,
  args: unknown,
): Promise<McpToolCallResult> {
  const tool = session.tools().find((candidate) => candidate.name === name)
  if (tool === undefined) {
    return mcpTextResult(`unknown tool ${name}`, true)
  }
  const binding = callBinding(session, args)
  if (binding === undefined) {
    return mcpTextResult(asRefusal(UNKNOWN_ROLE_MESSAGE), true)
  }
  if (binding.sessionId === undefined) {
    return mcpTextResult(asRefusal(NO_SESSION_MESSAGE), true)
  }
  try {
    const result = await tool.execute(binding.args, {
      [SESSION_ID_FIELD]: binding.sessionId,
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
  readonly roles: RoleCredentials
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
  const { config, parts, bridge, admission, roles } = context
  return {
    list: () => [...BRIDGE_TOOL_DEFINITIONS, ...parts.tools().map(toMcpTool)],
    call: async (name, args, cancel) => {
      const release = admission.admit(name, args)
      if (release === undefined) {
        return laneFullResult(name)
      }
      const session: CoreSession = {
        tools: parts.tools,
        sessionId: config.sessionId,
        signal: AbortSignal.any([stop, cancel]),
        roles,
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
  type BridgeContext,
  callCoreTool,
  LANE_FULL_MESSAGE,
  NO_SESSION_MESSAGE,
  type RouterContext,
  routeCall,
  serverRouter,
  UNKNOWN_ROLE_MESSAGE,
}
