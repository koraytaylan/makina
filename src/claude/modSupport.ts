/**
 * Shared helpers of the Claude Code mod's registration modules: the engine calls and their
 * credential, the transcript writer, the bridge tool names and the sleep and main-chat checks. The
 * mod is loaded by Claude's own loader, so this module imports only relative modules and type
 * declarations.
 */

import { PRODUCT_NAME } from "../commandText.ts"
import { asRefusal, plainCauseText } from "../errorMessage.ts"
import { printableExcerpt } from "../excerpt.ts"
import { MAKINA_MCP_SERVER } from "../permissions.ts"
import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_TOKEN_RELATIVE_PATH,
  BRIDGE_TOOL_NAMES,
  MAX_BRIDGE_TOKEN_LENGTH,
  MAX_COMMAND_TEXT_CHARS,
} from "./bridgeProtocol.ts"
import { parseHostCommandResult, parseToolPayload } from "./bridgeReplies.ts"
import { commandLabel } from "./commandCatalog.ts"
import { mcpToolName } from "./mcpToolNames.ts"
import type { ModHookContext } from "./modTypes.js"

/** Refusal shown to the model when it calls a host-only bridge tool directly. */
const BRIDGE_DENY_MESSAGE = `This ${PRODUCT_NAME} tool is used only by the ${PRODUCT_NAME} mod itself.`

/**
 * Most characters of a command result or a notice the toast shows. Exported so the tests bound the
 * toast by the production cap.
 */
const TOAST_CHARACTERS = 200

/**
 * Most characters of one transcript line, the mod's prefix included. A notice or activity text is
 * bounded only by the bridge's payload bytes, so a longer text is shortened with an omission marker
 * rather than written whole. Exported so the tests bound the line by the production cap.
 */
const MAX_TRANSCRIPT_LINE_CHARACTERS = 2000

/** The namespaced MCP server key the mod calls the engine by. */
function serverName($: ModHookContext): string {
  return `plugin:${$.plugin.name}:${MAKINA_MCP_SERVER}`
}

/** What a mod command shows the person: the engine's text, which says whether the command succeeded. */
interface CommandOutcome {
  readonly ok: boolean
  readonly text: string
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
    parseToolPayload(await $.mcp.call(serverName($), BRIDGE_COMMAND_TOOL, { name, args, token })),
  )
  if (result.ok) {
    return { ok: true, text: result.text }
  }
  return { ok: false, text: result.message }
}

/**
 * Shows one printable, bounded line on the transcript, the only surface the mod writes to, with the
 * mod's prefix. Every control and line break becomes a space, so the whole text stays on the line,
 * and the line is shortened to MAX_TRANSCRIPT_LINE_CHARACTERS.
 */
function logTranscript($: ModHookContext, text: string): void {
  $.ui.log(printableExcerpt(`${PRODUCT_NAME}: ${text}`, MAX_TRANSCRIPT_LINE_CHARACTERS), {
    to: "transcript",
  })
}

/**
 * The namespaced name the model sees for one of this plugin's MCP tools: Claude Code names a
 * plugin's server `plugin_<plugin>_<server key>`.
 */
function pluginMcpToolName(pluginName: string, tool: string): string {
  return mcpToolName(`plugin_${pluginName}_${MAKINA_MCP_SERVER}`, tool)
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

/**
 * Reads the credential the engine wrote. The model runs as the same user and can rewrite the
 * file, so an empty or over-long credential is refused before the loop sends it. The declared
 * `$.fs.read` takes no byte bound, so the length check after the read is the only gate.
 */
async function readBridgeToken($: ModHookContext): Promise<string> {
  const token = (await $.fs.read(`${$.plugin.root}/${BRIDGE_TOKEN_RELATIVE_PATH}`)).trim()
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
  type CommandOutcome,
  engineCommandOutcome,
  isBridgeTool,
  isMainChatSession,
  logTranscript,
  MAX_TRANSCRIPT_LINE_CHARACTERS,
  pluginMcpToolName,
  readBridgeToken,
  runCommandInEngine,
  serverName,
  sleepFor,
  TOAST_CHARACTERS,
}
