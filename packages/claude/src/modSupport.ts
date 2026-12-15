/**
 * Shared helpers of the Claude Code mod's registration modules: the calls to the engine server and
 * their credential, the transcript writer, the sleep and the main-chat check. The mod reaches the
 * server over the server's own Unix socket; MCP is asked only where that socket is. The mod is
 * loaded by Claude's own loader, so this module imports only relative modules and type declarations.
 */

import { PRODUCT_NAME } from "../../core/src/commandText.ts"
import { asRefusal, shownCause } from "../../core/src/errorMessage.ts"
import { printableExcerpt, printableStart } from "../../core/src/excerpt.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { parseJsonText } from "../../core/src/jsonSpans.ts"
import { MAKINA_MCP_SERVER } from "../../core/src/permissions.ts"
import {
  AUTHORIZATION_HEADER,
  BEARER_SCHEME,
  BRIDGE_CALL_PATH,
  BRIDGE_COMMAND_CALL,
  BRIDGE_HELLO_TOOL,
  type BridgeCallName,
  type BridgeRefusalReason,
  ENGINE_CALL_TIMEOUT_MS,
  ENGINE_COMMAND_TIMEOUT_MS,
  ENGINE_ORIGIN,
  MAX_BRIDGE_TOKEN_LENGTH,
  MAX_COMMAND_TEXT_CHARS,
} from "./bridgeProtocol.ts"
import { parseHostCommandResult, parseHostHelloResult, parseToolPayload } from "./bridgeReplies.ts"
import { commandLabel } from "./commandCatalog.ts"
import { mcpToolName, pluginMcpServerName } from "./mcpToolNames.ts"
import type { ModHookContext } from "./modTypes.js"

/** Refusal shown to the model when it calls the mod's own tool directly. */
const BRIDGE_DENY_MESSAGE = `This ${PRODUCT_NAME} tool is used only by the ${PRODUCT_NAME} mod itself.`

/** Most characters of a command result or a notice the toast shows. */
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

/** Process-wide registry key of where the mod last found its engine server. */
const ENGINE_ADDRESS_REGISTRY_NAME = "claude-engine-address"

/** The HTTP status of a request whose credential the server refused, or when reloading/unavailable. */
const UNAUTHORIZED_STATUS = 401
const SERVICE_UNAVAILABLE_STATUS = 503

/** Where an engine server listens and keeps its credential, as host_hello answers. */
interface EngineEndpointPaths {
  readonly socket: string
  readonly credential: string
}

/** The endpoint the mod last learned from host_hello, kept across reloads; undefined until learned. */
interface EngineAddress {
  endpoint: EngineEndpointPaths | undefined
  learning: Promise<EngineEndpointPaths> | undefined
  epoch: number
}

/** A server's socket and the credential read for it: what one call to the server needs. */
interface EngineAccess {
  readonly socket: string
  readonly token: string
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
 * Runs one mod command in the engine through the host_command call and returns the text it answers
 * with. A failure to reach the engine is the command's text too, so nothing escapes as a throw.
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
        `${commandLabel(name)} did not reach the Makina engine: ${shownCause(error)}`,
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
  const result = parseHostCommandResult(
    await callEngine($, BRIDGE_COMMAND_CALL, { name, args }, ENGINE_COMMAND_TIMEOUT_MS),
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

/** Whether a tool call names host_hello, the one tool of this plugin's server that only the mod may call. */
function isBridgeTool($: ModHookContext, tool: string): boolean {
  return tool === pluginMcpToolName($.plugin.name, BRIDGE_HELLO_TOOL)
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

/** The cached engine address, shared by every hook of this process. */
function engineAddress(): EngineAddress {
  return reloadSafeRegistry(ENGINE_ADDRESS_REGISTRY_NAME, () => ({
    endpoint: undefined,
    learning: undefined,
    epoch: 0,
  }))
}

/** Drop the cached engine endpoint so the next access discovers the current server. */
function forgetEngineAddress(): void {
  const address = engineAddress()
  address.epoch += 1
  address.endpoint = undefined
  address.learning = undefined
}

async function fetchEngineEndpoint($: ModHookContext): Promise<EngineEndpointPaths> {
  const address = engineAddress()
  const startEpoch = address.epoch
  const connected = await $.mcp.connect(MAKINA_MCP_SERVER)
  if (!connected.isConnected) {
    throw new Error(asRefusal(`the ${PRODUCT_NAME} server did not connect: ${connected.message}`))
  }
  const { socket, credential } = parseHostHelloResult(
    parseToolPayload(await $.mcp.call(serverName($), BRIDGE_HELLO_TOOL, {})),
  )
  const endpoint = { socket, credential }
  if (address.epoch === startEpoch) {
    address.endpoint = endpoint
  }
  return endpoint
}

/**
 * Asks Claude Code, through host_hello, where this session's engine server listens, and caches the answer.
 * The engine's MCP server joins the session after the mod's session.start, so it is connected first: that
 * connection starts the relay, which starts the engine server when none runs. A server that cannot connect
 * is refused with its reason; concurrent callers share one in-flight lookup.
 */
function learnEngineEndpoint($: ModHookContext): Promise<EngineEndpointPaths> {
  const address = engineAddress()
  if (address.learning !== undefined) {
    return address.learning
  }
  const learning = fetchEngineEndpoint($).finally(() => {
    if (address.learning === learning) {
      address.learning = undefined
    }
  })
  address.learning = learning
  return learning
}

/** The credential in an endpoint's file; an empty or over-long one is refused before anything sends it. */
async function readCredential($: ModHookContext, endpoint: EngineEndpointPaths): Promise<string> {
  const token = (await $.fs.read(endpoint.credential)).trim()
  if (token === "") {
    throw new Error(asRefusal("the Makina engine connection key file is empty"))
  }
  if (token.length > MAX_BRIDGE_TOKEN_LENGTH) {
    const tooLong = `the Makina engine connection key file is longer than ${MAX_BRIDGE_TOKEN_LENGTH} characters`
    throw new Error(asRefusal(tooLong))
  }
  return token
}

/**
 * This session's engine server and its credential. A cached endpoint whose credential cannot be read
 * belongs to a server that has ended, so the endpoint is learned again once, which finds the server
 * that took its place. The declared `$.fs.read` takes no byte bound, so the length check after the
 * read is the only gate.
 */
async function engineAccess($: ModHookContext): Promise<EngineAccess> {
  const cached = engineAddress().endpoint
  if (cached !== undefined) {
    try {
      return { socket: cached.socket, token: await readCredential($, cached) }
    } catch {
      forgetEngineAddress()
    }
  }
  const endpoint = await learnEngineEndpoint($)
  return { socket: endpoint.socket, token: await readCredential($, endpoint) }
}

/**
 * Makes one bridge call on the engine server `access` names and resolves with the JSON it answers.
 * A request the server did not answer, or whose credential it refused, drops the cached endpoint, so
 * the next call asks Claude Code where the server is now.
 * @throws {Error} When the request does not reach the server, or its answer is not JSON.
 */
async function callEngineAt(
  $: ModHookContext,
  access: EngineAccess,
  call: { readonly name: BridgeCallName; readonly body: Record<string, unknown> },
  timeoutMs: number = ENGINE_CALL_TIMEOUT_MS,
): Promise<unknown> {
  const response = await $.http
    .fetch(`${ENGINE_ORIGIN}${BRIDGE_CALL_PATH}${call.name}`, {
      method: "POST",
      headers: {
        [AUTHORIZATION_HEADER]: `${BEARER_SCHEME} ${access.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(call.body),
      socketPath: access.socket,
      timeoutMs,
    })
    .catch((error: unknown) => {
      forgetEngineAddress()
      throw error
    })
  if (response.status === UNAUTHORIZED_STATUS || response.status === SERVICE_UNAVAILABLE_STATUS) {
    forgetEngineAddress()
  }
  const answer = parseJsonText(response.text)
  if (answer === undefined) {
    throw new TypeError("an answer that is not JSON")
  }
  return answer
}

/** Makes one bridge call on this session's engine server; see {@link callEngineAt}. */
async function callEngine(
  $: ModHookContext,
  name: BridgeCallName,
  body: Record<string, unknown>,
  timeoutMs: number = ENGINE_CALL_TIMEOUT_MS,
): Promise<unknown> {
  return callEngineAt($, await engineAccess($), { name, body }, timeoutMs)
}

/**
 * Whether this process is the main chat, which alone may reach the engine server. The engine seals every
 * role process with `MAKINA_ROLE_RULES`, and a role must never hold the main credential, so an
 * unreadable environment counts as a role (fail closed). The name is a literal because the mod API
 * lists the variables a module reads by literal name; the role side spells the same name in
 * `roleEnv.ts`, which the tests pin.
 */
type SessionRoleKind = "unknown" | "main" | "role"

async function detectSessionRole($: ModHookContext): Promise<SessionRoleKind> {
  try {
    const roleRules = await $.env.get("MAKINA_ROLE_RULES")
    if (roleRules === undefined || roleRules === "") {
      return "main"
    }
    return "role"
  } catch {
    return "unknown"
  }
}

async function isMainChatSession($: ModHookContext): Promise<boolean> {
  return (await detectSessionRole($)) === "main"
}

export {
  BRIDGE_DENY_MESSAGE,
  type CommandOutcome,
  callEngine,
  callEngineAt,
  detectSessionRole,
  ENGINE_ADDRESS_REGISTRY_NAME,
  type EngineAccess,
  engineAccess,
  engineCommandOutcome,
  forgetEngineAddress,
  isBridgeTool,
  isMainChatSession,
  logDebug,
  logTranscript,
  MAX_TRANSCRIPT_LINE_CHARACTERS,
  pluginMcpToolName,
  runCommandInEngine,
  type SessionRoleKind,
  serverName,
  sleepFor,
  toastText,
}
