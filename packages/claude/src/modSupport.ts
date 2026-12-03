/**
 * Shared helpers of the Claude Code mod's registration modules: the engine calls and their
 * credential, the transcript writer, the bridge tool names and the sleep and main-chat checks. The
 * mod is loaded by Claude's own loader, so this module imports only relative modules and type
 * declarations.
 */

import { PRODUCT_NAME } from "../../core/src/commandText.ts"
import { asRefusal, plainCauseText } from "../../core/src/errorMessage.ts"
import { printableExcerpt, printableStart } from "../../core/src/excerpt.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { MAKINA_MCP_SERVER } from "../../core/src/permissions.ts"
import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_HELLO_TOOL,
  BRIDGE_TOOL_NAMES,
  type BridgeRefusalReason,
  bridgeTokenRelativePath,
  MAX_BRIDGE_TOKEN_LENGTH,
  MAX_COMMAND_TEXT_CHARS,
} from "./bridgeProtocol.ts"
import {
  isUnauthorizedPayload,
  parseHostCommandResult,
  parseHostHelloInstance,
  parseToolPayload,
} from "./bridgeReplies.ts"
import { commandLabel } from "./commandCatalog.ts"
import { mcpToolName, pluginMcpServerName } from "./mcpToolNames.ts"
import type { ModHookContext } from "./modTypes.js"

/** Refusal shown to the model when it calls a host-only bridge tool directly. */
const BRIDGE_DENY_MESSAGE = `This ${PRODUCT_NAME} tool is used only by the ${PRODUCT_NAME} mod itself.`

/**
 * Most characters of a command result or a notice the toast shows. Exported so the tests bound the
 * toast by the production cap.
 */
const TOAST_CHARACTERS = 200

/** A toast's text: printable, and cut at its end to TOAST_CHARACTERS, since a toast is read from its start. */
function toastText(text: string): string {
  return printableStart(text, TOAST_CHARACTERS)
}

/**
 * Most characters of one transcript line, the mod's prefix included. A notice or activity text is
 * bounded only by the bridge's payload bytes, so a longer text is shortened with an omission marker
 * rather than written whole. Exported so the tests bound the line by the production cap.
 */
const MAX_TRANSCRIPT_LINE_CHARACTERS = 2000

/** Process-wide registry key of the engine instance whose credential file the mod reads. */
const BRIDGE_INSTANCE_REGISTRY_NAME = "claude-bridge-instance"

/** The engine instance the mod last learned from host_hello, kept across reloads; undefined until learned. */
interface BridgeInstance {
  instance: string | undefined
}

/** The namespaced MCP server key the mod calls the engine by. */
function serverName($: ModHookContext): string {
  return `plugin:${$.plugin.name}:${MAKINA_MCP_SERVER}`
}

/**
 * What a mod command shows the person: the engine's text, which says whether the command succeeded,
 * and the bridge's reason code when the engine refused it (absent when the engine was not reached).
 */
interface CommandOutcome {
  readonly ok: boolean
  readonly text: string
  readonly reason?: BridgeRefusalReason
}

/**
 * Runs one mod command in the engine through the host_command bridge tool and returns the text it
 * answers with. A failure to reach the engine is the command's text too, so nothing escapes as a throw.
 */
async function runCommandInEngine(
  $: ModHookContext,
  name: string,
  args: string,
): Promise<CommandOutcome> {
  try {
    return await engineCommandOutcome($, name, args)
  } catch (error) {
    return {
      ok: false,
      text: printableExcerpt(
        `${commandLabel(name)} did not reach Claude Code: ${plainCauseText(error)}`,
        MAX_COMMAND_TEXT_CHARS,
      ),
    }
  }
}

/** The engine's answer to one mod command; a failure to reach the engine throws. */
async function engineCommandOutcome(
  $: ModHookContext,
  name: string,
  args: string,
): Promise<CommandOutcome> {
  const token = await readBridgeToken($)
  const result = parseHostCommandResult(
    parseToolPayload(await callBridgeTool($, BRIDGE_COMMAND_TOOL, { name, args, token })),
  )
  if (result.ok) {
    return { ok: true, text: result.text }
  }
  return { ok: false, text: result.message, reason: result.reason }
}

/**
 * Shows one printable, bounded line on the transcript, the only surface the mod writes to, with the
 * mod's prefix. Every control and line break becomes a space, so the whole text stays on the line,
 * and the line is shortened to MAX_TRANSCRIPT_LINE_CHARACTERS.
 */
function logTranscript($: ModHookContext, text: string): void {
  $.ui.log(printableExcerpt(text, MAX_TRANSCRIPT_LINE_CHARACTERS), {
    to: "transcript",
  })
}

/**
 * Writes one printable, bounded line to the debug log alone, nothing on screen: the sink of the mod's
 * routine failures and progress lines, which a person need not see in the transcript.
 */
function logDebug($: ModHookContext, text: string): void {
  $.ui.log(printableExcerpt(text, MAX_TRANSCRIPT_LINE_CHARACTERS), { to: "debug" })
}

/**
 * The namespaced name the model sees for one of this plugin's MCP tools: Claude Code names a
 * plugin's server `plugin_<plugin>_<server key>`.
 */
function pluginMcpToolName(pluginName: string, tool: string): string {
  return mcpToolName(pluginMcpServerName(pluginName, MAKINA_MCP_SERVER), tool)
}

/** Whether a tool call names one of this plugin's host-only bridge tools. */
function isBridgeTool($: ModHookContext, tool: string): boolean {
  return BRIDGE_TOOL_NAMES.some((name) => tool === pluginMcpToolName($.plugin.name, name))
}

/** Resolves after `ms`, or as soon as `signal` aborts, cancelling the clock timer. */
function sleepFor($: ModHookContext, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const finish = (): void => {
      timer.cancel()
      signal.removeEventListener("abort", finish)
      resolve()
    }
    const timer = $.clock.after(ms, finish)
    signal.addEventListener("abort", finish, { once: true })
  })
}

/** The cached engine instance, shared by every hook of this process. */
function bridgeInstance(): BridgeInstance {
  return reloadSafeRegistry(
    BRIDGE_INSTANCE_REGISTRY_NAME,
    (): BridgeInstance => ({ instance: undefined }),
  )
}

/**
 * Asks this session's engine, through host_hello, which instance names its credential file, and caches it. The
 * engine's server joins the session after the mod's session.start, so the server is connected first: a call before
 * that finds no tool, and a server that cannot connect is refused with its reason.
 */
async function learnBridgeInstance($: ModHookContext): Promise<string> {
  const connected = await $.mcp.connect(MAKINA_MCP_SERVER)
  if (!connected.isConnected) {
    throw new Error(asRefusal(`the ${PRODUCT_NAME} server did not connect: ${connected.message}`))
  }
  const instance = parseHostHelloInstance(
    parseToolPayload(await $.mcp.call(serverName($), BRIDGE_HELLO_TOOL, {})),
  )
  bridgeInstance().instance = instance
  return instance
}

/**
 * Calls one bridge tool on this session's engine. An unauthorized refusal means the cached instance names another
 * engine's credential (this session's engine restarted), so the cache is dropped and the next read learns it anew.
 */
async function callBridgeTool(
  $: ModHookContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const result = await $.mcp.call(serverName($), tool, args)
  let payload: unknown
  try {
    payload = parseToolPayload(result)
  } catch {
    return result
  }
  if (isUnauthorizedPayload(payload)) {
    bridgeInstance().instance = undefined
  }
  return result
}

/**
 * Reads the credential this session's engine wrote, from the file its instance names. A cached instance whose file
 * cannot be read is learned again once, since its engine may have restarted under a new instance. The model runs as
 * the same user and can rewrite the file, so an empty or over-long credential is refused before the loop sends it.
 * The declared `$.fs.read` takes no byte bound, so the length check after the read is the only gate.
 */
async function readBridgeToken($: ModHookContext): Promise<string> {
  const read = (instance: string) =>
    $.fs.read(`${$.plugin.root}/${bridgeTokenRelativePath(instance)}`)
  const cached = bridgeInstance().instance
  let text: string
  if (cached === undefined) {
    text = await read(await learnBridgeInstance($))
  } else {
    text = await read(cached).catch(async () => read(await learnBridgeInstance($)))
  }
  const token = text.trim()
  if (token === "") {
    throw new Error(asRefusal("the Claude Code connection key file is empty"))
  }
  if (token.length > MAX_BRIDGE_TOKEN_LENGTH) {
    throw new Error(
      asRefusal(
        `the Claude Code connection key file is longer than ${MAX_BRIDGE_TOKEN_LENGTH} characters`,
      ),
    )
  }
  return token
}

/**
 * Whether this process is the main chat, which alone may use the bridge. The engine seals every
 * role process with `MAKINA_ROLE_RULES`, and a role must never hold the main credential, so an
 * unreadable environment counts as a role (fail closed). The name is a literal because the mod API
 * lists the variables a module reads by literal name; the role side spells the same name in
 * `roleEnv.ts`, which the tests pin.
 */
async function isMainChatSession($: ModHookContext): Promise<boolean> {
  try {
    const roleRules = await $.env.get("MAKINA_ROLE_RULES")
    return roleRules === undefined || roleRules === ""
  } catch {
    return false
  }
}

export {
  BRIDGE_DENY_MESSAGE,
  BRIDGE_INSTANCE_REGISTRY_NAME,
  type CommandOutcome,
  callBridgeTool,
  engineCommandOutcome,
  isBridgeTool,
  isMainChatSession,
  logDebug,
  logTranscript,
  MAX_TRANSCRIPT_LINE_CHARACTERS,
  pluginMcpToolName,
  readBridgeToken,
  runCommandInEngine,
  serverName,
  sleepFor,
  TOAST_CHARACTERS,
  toastText,
}
