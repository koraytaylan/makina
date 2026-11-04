/**
 * Makina's Claude Code mod. It starts the bridge loop on session.start, aborts it and settles its
 * held poll on session.end, denies model-origin calls to the bridge tools, posts the main
 * session's model and effort to the engine on each turn step, and runs the makina slash commands
 * in the engine through host_command. It delivers queued requests on
 * Claude's surface: reports are submitted as prompts, notices and activity are shown on the
 * transcript (notices also as a toast), command results are toasted, the engine's status line is
 * pinned under the prompt, and every decision stays in the engine. This module is
 * loaded by Claude's own loader, so it imports only relative modules and type declarations.
 */

import { doublingBackoffMs } from "../backoff.ts"
import { PRODUCT_NAME, STOP_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { asRefusal, errorMessage, plainCauseText, refusalReason } from "../errorMessage.ts"
import { excerpt, printableExcerpt } from "../excerpt.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { ignoreRejection, noop } from "../noop.ts"
import { MAKINA_MCP_SERVER } from "../permissions.ts"
import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_FACTS_TOOL,
  BRIDGE_POLL_TOOL,
  BRIDGE_REPLY_TOOL,
  BRIDGE_RETRY_BACKOFF_MS,
  BRIDGE_STATUS_TOOL,
  BRIDGE_TOKEN_RELATIVE_PATH,
  BRIDGE_TOOL_NAMES,
  type BridgeJson,
  type HostRequest,
  MAX_BRIDGE_TOKEN_LENGTH,
  MAX_COMMAND_TEXT_CHARS,
  statusUnavailableLine,
} from "./bridgeProtocol.ts"
import {
  parseHostCommandResult,
  parseHostFactsResult,
  parseHostPollResult,
  parseHostStatusLine,
  parseToolPayload,
} from "./bridgeReplies.ts"
import { type HostRequestPayload, isHostRequestPayload } from "./bridgeRequests.ts"
import {
  CLAUDE_COMMAND_CATALOG,
  commandLabel,
  MOD_REQUEST_COMMAND_NAME,
  parseConfirmation,
} from "./commandCatalog.ts"
import { confirmedArguments } from "./commandConfirm.ts"
import { dashboardPaneTree, type PaneState } from "./dashboardPaneView.tsx"
import { mcpToolName } from "./mcpToolNames.ts"
import { runModLoop } from "./modLoop.ts"
import {
  type ModLoopPorts,
  newDeliveryState,
  REFUSED_CAUSES,
  reportedText,
} from "./modLoopDelivery.ts"
import type { ModHookContext, ModOn, Register } from "./modTypes.js"
import { PANE_ID, PANE_REQUEST_ARGUMENT, PANE_TITLE, parsePaneModel } from "./paneModel.ts"
import { refreshProgressBand, registerProgressBand } from "./progressBandHook.ts"
import { opensPicker, pickedRun } from "./settingsPicker.ts"

/** Refusal shown to the model when it calls a host-only bridge tool directly. */
const BRIDGE_DENY_MESSAGE = `This ${PRODUCT_NAME} tool is used only by the ${PRODUCT_NAME} mod itself.`

/** Refusal of a mod command run from a factory role, which only the main chat may run. */
function mainChatOnlyRefusal(name: string): string {
  return `${commandLabel(name)} runs only in the main chat, not in a factory role`
}

/** Transcript text of a loop that another poll superseded; the mod restarts it under a new id. */
const SUPERSEDED_LOOP_TEXT =
  "the connection to Claude Code was taken over by a newer one and is reconnecting"

/** Radix of the random loop id, and the offset that drops the leading "0." of the random fraction. */
const LOOP_ID_RADIX = 36
const LOOP_ID_RANDOM_OFFSET = 2

/** How often the mod asks the engine for the status line the prompt shows; a run's progress stays current at this pace. */
const STATUS_REFRESH_MS = 1000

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

/**
 * Most characters of a hook's drop reason the mod keeps. The reason rides back to the engine in a
 * host_reply, whose payload is bounded, and an over-long reason would make that reply refused.
 */
const MAX_DROP_REASON_CHARACTERS = 512

/** Name of the handler the mod records on every applied request, so the engine can attribute its ack. */
const MOD_HANDLER = "makina-mod"

/** Registry name of the delivery state the bridge loops share, so a restarted loop keeps its acks. */
const DELIVERY_REGISTRY_NAME = "claudeModDelivery"

/** Registry name of the facts the mod last posted, so an unchanged turn step posts nothing. */
const FACTS_REGISTRY_NAME = "claudeModFacts"

/** Registry name of the pane state the dashboard render hook draws, shared by the command and the status tick. */
const DASHBOARD_PANE_REGISTRY_NAME = "claudeDashboardPane"

/** The line /makina answers once the dashboard pane is drawn. */
const DASHBOARD_PANE_OPENED_TEXT = `${PANE_TITLE} dashboard pane is open.`

/** The line the pane shows when the engine's pane model cannot be read. */
const PANE_UNREADABLE_TEXT = `${PRODUCT_NAME}: dashboard data could not be read`

/** The transcript sentence for a pane refresh that failed; the raw error stays out of the transcript. */
const PANE_REFRESH_FAILED_TEXT = "the dashboard pane could not be refreshed"

/** What the transcript calls the pane's internal request, in place of the request command's name. */
const PANE_REQUEST_LABEL = "the dashboard request"

/**
 * The pane state holder: the registry keeps it across reloads, so a reloaded module still draws the pane.
 * `failure` is the text of the last failure the pane logged, cleared by a success, so a run of identical
 * failures on the status tick writes one transcript line.
 */
interface PaneHolder {
  state: PaneState
  failure: string | undefined
}

/**
 * The facts last posted to the engine, as the key that identifies them, and the bridge credential they
 * were posted under: a new credential is a restarted engine that holds none of them. `failure` is the
 * text of the last failed turn-step post logged, cleared by a success, so a run of identical failures
 * writes one line.
 */
interface PostedFacts {
  key: string | undefined
  token: string | undefined
  failure: string | undefined
}

/** The shared facts state the turn steps post through. */
function postedFacts(): PostedFacts {
  return reloadSafeRegistry(
    FACTS_REGISTRY_NAME,
    (): PostedFacts => ({ key: undefined, token: undefined, failure: undefined }),
  )
}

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
 * The line the engine reports for the prompt. A reply that cannot be read or is refused is the
 * unavailable line instead, so a stale line is never shown as current.
 */
async function fetchStatusLine($: ModHookContext): Promise<string> {
  try {
    const token = await readBridgeToken($)
    const reply = parseHostStatusLine(
      parseToolPayload(await $.mcp.call(serverName($), BRIDGE_STATUS_TOOL, { token })),
    )
    if (reply.ok) {
      return reply.statusLine
    }
    return statusUnavailableLine(refusalReason(reply.message))
  } catch (error) {
    return statusUnavailableLine(plainCauseText(error))
  }
}

/** The shared pane state the render hook draws and the command and status tick fill. */
function paneHolder(): PaneHolder {
  return reloadSafeRegistry(
    DASHBOARD_PANE_REGISTRY_NAME,
    (): PaneHolder => ({
      state: undefined,
      failure: undefined,
    }),
  )
}

/**
 * Reads the engine's pane model into the pane state and returns why it could not be read, or undefined
 * once it was. A refused, failed or unreadable reply shows the unavailable line, so a stale model is
 * never drawn as current, and its detail never shows the internal request command.
 */
async function readDashboardPane($: ModHookContext): Promise<string | undefined> {
  try {
    const outcome = await engineCommandOutcome($, MOD_REQUEST_COMMAND_NAME, PANE_REQUEST_ARGUMENT)
    if (!outcome.ok) {
      paneHolder().state = PANE_UNREADABLE_TEXT
      return `${PANE_REFRESH_FAILED_TEXT}: ${outcome.text.replaceAll(commandLabel(MOD_REQUEST_COMMAND_NAME), PANE_REQUEST_LABEL)}`
    }
    const model = parsePaneModel(outcome.text)
    if (model === undefined) {
      paneHolder().state = PANE_UNREADABLE_TEXT
      return `${PANE_REFRESH_FAILED_TEXT}: Claude Code sent dashboard data that cannot be read`
    }
    paneHolder().state = model
    return undefined
  } catch {
    paneHolder().state = PANE_UNREADABLE_TEXT
    return PANE_REFRESH_FAILED_TEXT
  }
}

/** Refreshes the pane's model; a failure is logged once per run of identical failures, and a success clears the run. */
async function refreshDashboardPane($: ModHookContext): Promise<void> {
  const failure = await readDashboardPane($)
  if (failure === undefined) {
    paneHolder().failure = undefined
    return
  }
  logPaneFailure($, failure)
}

/** Logs a pane failure on the transcript unless it repeats the failure logged last. */
function logPaneFailure($: ModHookContext, text: string): void {
  const holder = paneHolder()
  if (holder.failure === text) {
    return
  }
  holder.failure = text
  logTranscript($, reportedText(text))
}

/**
 * Re-reads the dashboard pane's model while the pane is placed. A failure to list the panes is
 * logged like any other pane failure, since the refresh has no caller to report it to.
 */
async function refreshOpenPane($: ModHookContext, signal: AbortSignal): Promise<void> {
  try {
    const pane = (await $.ui.panes()).find((listed) => listed.id === PANE_ID)
    if (pane === undefined || !pane.isPlaced || signal.aborted) {
      return
    }
    await refreshDashboardPane($)
  } catch {
    paneHolder().state = PANE_UNREADABLE_TEXT
    logPaneFailure($, PANE_REFRESH_FAILED_TEXT)
  }
}

/**
 * Re-reads the dashboard pane's model and the progress band's reading, then redraws both with one
 * ui.render invalidation (P5-D6). The status tick, a ui.refresh request and every delivered report,
 * notice and activity run it, so a run event shows on the surfaces at once and not a tick later.
 */
async function redrawRunViews($: ModHookContext, signal: AbortSignal): Promise<void> {
  await refreshOpenPane($, signal)
  await refreshProgressBand((args) => runCommandInEngine($, MOD_REQUEST_COMMAND_NAME, args))
  if (!signal.aborted) {
    $.ui.invalidate("ui.render")
  }
}

/**
 * Pins one status refresh under the prompt, unless the session has ended while it was in flight:
 * the end clears the status, so a late line would stay pinned after the session. The open dashboard
 * pane and the progress band are re-read on the same tick.
 */
async function refreshStatus($: ModHookContext, signal: AbortSignal): Promise<void> {
  const line = await fetchStatusLine($)
  if (!signal.aborted) {
    $.ui.status(line)
  }
  await redrawRunViews($, signal)
}

/**
 * Opens the dashboard pane for an interactive /makina and fills it. False when the pane is not
 * drawn (an unplaced or refused open), so the command prints its text summary instead.
 */
async function openDashboardPane($: ModHookContext): Promise<boolean> {
  try {
    const { isPlaced } = await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
    if (!isPlaced) {
      return false
    }
  } catch (error) {
    logTranscript($, `dashboard pane did not open: ${plainCauseText(error)}`)
    return false
  }
  await refreshDashboardPane($)
  $.ui.invalidate("ui.render")
  return true
}

/**
 * Starts the status refresh of the main chat: one refresh now and then one per period, with at most
 * one request in flight, until the session's unload aborts `signal`.
 */
function startStatusRefresh($: ModHookContext, signal: AbortSignal): void {
  let inFlight = false
  const tick = (): void => {
    if (signal.aborted || inFlight) {
      return
    }
    inFlight = true
    ignoreRejection(
      refreshStatus($, signal).finally(() => {
        inFlight = false
      }),
    )
  }
  const timer = $.clock.every(STATUS_REFRESH_MS, tick)
  // An already-aborted signal never fires its listener, so cancel the timer here instead.
  if (signal.aborted) {
    timer.cancel()
    return
  }
  signal.addEventListener("abort", () => timer.cancel(), { once: true })
  tick()
}

/** Lists every mod command with Claude Code. The listing is best-effort: a refusal is ignored, and the command runs stay registered. */
function registerCommands($: ModHookContext): void {
  for (const spec of CLAUDE_COMMAND_CATALOG) {
    ignoreRejection($.command.register({ ...spec }))
  }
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

/**
 * Starts one bridge loop; a failure that escapes the loop is shown to the person. The dedupe state
 * is registry-held, so a loop that succeeds an aborted one never re-applies its unacked effects.
 * A poll from another caller can supersede this loop while the session lives; the loop then restarts
 * under a new id after a doubling delay per consecutive supersede, so two live loops cannot
 * supersede each other in a hot loop, and a foreign poll never leaves the session without its bridge.
 * `supersedes` counts the consecutive supersedes this restart chain has absorbed; a loop that
 * completed a poll of its own was healthy, so its supersede starts the chain over at the base delay.
 */
function startLoop($: ModHookContext, signal: AbortSignal, supersedes = 0): void {
  const delivery = reloadSafeRegistry(DELIVERY_REGISTRY_NAME, newDeliveryState)
  const health: { polled: boolean } = { polled: false }
  const ports = bridgePorts(
    $,
    () => {
      health.polled = true
    },
    signal,
  )
  runModLoop({ loopId: newLoopId(), ports, signal, delivery }).then(
    (exit) => {
      if (exit === "superseded" && !signal.aborted) {
        // A healthy restart counts as the first supersede of a fresh chain.
        let attempt = supersedes + 1
        if (health.polled) {
          attempt = 1
        }
        // A chain of supersedes writes its line once, as a run of identical lines; a fresh chain writes it again.
        if (attempt === 1) {
          logTranscript($, SUPERSEDED_LOOP_TEXT)
        }
        const delay = doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, attempt)
        sleepFor($, delay, signal).then(() => {
          if (!signal.aborted) {
            startLoop($, signal, attempt)
          }
        })
      }
    },
    (error: unknown) => {
      logTranscript(
        $,
        `lost the connection to Claude Code and stopped: ${plainCauseText(error)}; reload the plugin to reconnect`,
      )
    },
  )
}

/**
 * Sends a zero-wait host_poll under a new loop id at session end. The settle is best-effort: it
 * does not reach the server once the session has ended, so the close still waits out the held
 * poll (docs/claude-code-port.md, Known gaps). A failure, or a refusal the engine answers, is
 * reported on the transcript, since no caller awaits the settle.
 */
async function settleHeldPoll($: ModHookContext, signal: AbortSignal): Promise<void> {
  let failure: string | undefined
  try {
    const token = await readBridgeToken($)
    const reply = parseHostPollResult(
      parseToolPayload(
        await bridgePorts($, noop, signal).poll({ waitMs: 0, loopId: newLoopId(), token }),
      ),
    )
    if (!reply.ok) {
      failure = REFUSED_CAUSES[reply.reason]
    }
  } catch (error) {
    failure = plainCauseText(error)
  }
  if (failure !== undefined) {
    logTranscript(
      $,
      `could not close the connection to Claude Code as the session closed: ${failure}`,
    )
  }
}

/** Identity of one loop: a clock stamp plus a random suffix, unique per session.start. */
function newLoopId(): string {
  return `${Date.now().toString(LOOP_ID_RADIX)}-${Math.random()
    .toString(LOOP_ID_RADIX)
    .slice(LOOP_ID_RANDOM_OFFSET)}`
}

/** Whether a tool call names one of this plugin's host-only bridge tools. */
function isBridgeTool($: ModHookContext, tool: string): boolean {
  return BRIDGE_TOOL_NAMES.some((name) => tool === pluginMcpToolName($.plugin.name, name))
}

/** Wires the loop to the plugin's MCP server, the credential file, the clock, the surfaces and the transcript. */
function bridgePorts(
  $: ModHookContext,
  pollCompleted: () => void,
  signal: AbortSignal,
): ModLoopPorts {
  const server = serverName($)
  return {
    poll: (args) => $.mcp.call(server, BRIDGE_POLL_TOOL, { ...args }),
    reply: (args) => $.mcp.call(server, BRIDGE_REPLY_TOOL, { ...args }),
    apply: (request) => applyRequest($, request, signal),
    pollCompleted,
    sleep: (ms, sleepSignal) => sleepFor($, ms, sleepSignal),
    readToken: () => readBridgeToken($),
    report: (message) => {
      logTranscript($, message)
    },
  }
}

/**
 * Delivers one queued request on Claude's surface and resolves the payload the engine acks. Every
 * request of a known kind then re-reads and redraws the run views, so a ui.refresh (and any run
 * event) shows at once. A payload of no known kind is acknowledged as unrecognized, after a
 * transcript line, so the queue is not wedged and nothing is applied, and nothing is redrawn.
 */
async function applyRequest(
  $: ModHookContext,
  request: HostRequest,
  signal: AbortSignal,
): Promise<BridgeJson> {
  const { payload } = request
  if (!isHostRequestPayload(payload)) {
    logTranscript(
      $,
      `an update from ${PANE_TITLE} was not recognized and was skipped; reload the plugin if this repeats`,
    )
    return { handledBy: MOD_HANDLER, outcome: "unrecognized" }
  }
  const outcome = await deliverKnownRequest($, payload)
  await redrawAfterDelivery($, signal)
  return outcome
}

/**
 * Redraws the run views once a request's effect has landed. A failure here is logged and contained:
 * an apply that threw would be recorded as unapplied and redelivered, which resubmits a prompt
 * that was already submitted.
 */
async function redrawAfterDelivery($: ModHookContext, signal: AbortSignal): Promise<void> {
  try {
    await redrawRunViews($, signal)
  } catch (error) {
    logTranscript(
      $,
      `the dashboard pane and progress band were not redrawn: ${plainCauseText(error)}`,
    )
  }
}

/**
 * Delivers a request of a known kind on Claude's surface. A report is submitted as a prompt (a hook
 * drop is its own outcome, and is written to the transcript with its reason so it never vanishes
 * silently), a notice is shown on the transcript and as a toast, and an activity is shown on the
 * transcript; none of them starts a turn except a submitted report. A ui.refresh has no effect of
 * its own beyond the redraw its caller runs.
 */
async function deliverKnownRequest(
  $: ModHookContext,
  payload: HostRequestPayload,
): Promise<BridgeJson> {
  if (payload.kind === "report") {
    const submitted = await $.prompt.submit({ text: payload.text })
    if ("drop" in submitted) {
      const reason = excerpt(submitted.drop, MAX_DROP_REASON_CHARACTERS)
      logTranscript($, `the report from ${PANE_TITLE} was not submitted: ${reason}`)
      return { handledBy: MOD_HANDLER, outcome: "dropped", reason }
    }
    return { handledBy: MOD_HANDLER, outcome: "submitted" }
  }
  if (payload.kind === "notice") {
    logTranscript($, payload.text)
    $.ui.toast(printableExcerpt(payload.text, TOAST_CHARACTERS))
    return { handledBy: MOD_HANDLER, outcome: "shown" }
  }
  if (payload.kind === "activity") {
    logTranscript($, payload.text)
    return { handledBy: MOD_HANDLER, outcome: "logged" }
  }
  return { handledBy: MOD_HANDLER, outcome: "refresh-acknowledged" }
}

/**
 * Posts the main session's model and effort to the engine when either differs from what was last
 * posted. The posted key is recorded only after the engine accepts the facts, so a refused post is
 * retried on the next step.
 */
async function postFacts($: ModHookContext, effort: string | number): Promise<void> {
  const facts = { model: await $.session.model(), effort: String(effort) }
  const key = JSON.stringify([facts.model, facts.effort])
  const token = await readBridgeToken($)
  const posted = postedFacts()
  if (posted.token !== token) {
    posted.key = undefined
    posted.token = token
  }
  if (posted.key === key) {
    return
  }
  const reply = parseHostFactsResult(
    parseToolPayload(await $.mcp.call(serverName($), BRIDGE_FACTS_TOOL, { ...facts, token })),
  )
  if (!reply.ok) {
    throw new Error(
      asRefusal(
        `${PANE_TITLE} did not record the model and effort: ${REFUSED_CAUSES[reply.reason]}`,
      ),
    )
  }
  // A credential that changed during the post belongs to a newer engine, which must be told again.
  if (posted.token === token) {
    posted.key = key
  }
}

/**
 * Posts the facts for one turn step; a failure never stops the turn. The failure is shown on the
 * transcript once per run of identical failures, and a success clears the run, so the next failure is shown again.
 */
function postFactsForStep($: ModHookContext, effort: string | number): void {
  ignoreRejection(
    postFacts($, effort).then(
      () => {
        postedFacts().failure = undefined
      },
      (error: unknown) => {
        const text = errorMessage(error)
        const posted = postedFacts()
        if (posted.failure === text) {
          return
        }
        posted.failure = text
        logTranscript($, `could not update the role model settings: ${plainCauseText(error)}`)
      },
    ),
  )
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

/**
 * The reply of an interactive bare /makina that drew the dashboard pane, or undefined where the text
 * summary answers: any other command, a non-interactive session, an argument, or a pane not drawn.
 */
async function paneCommandReply(
  $: ModHookContext,
  name: string,
  args: string,
  interactive: boolean,
): Promise<string | undefined> {
  if (name !== SUMMARY_COMMAND_NAME || !interactive || args.trim() !== "") {
    return undefined
  }
  if (await openDashboardPane($)) {
    $.ui.toast(printableExcerpt(DASHBOARD_PANE_OPENED_TEXT, TOAST_CHARACTERS))
    return DASHBOARD_PANE_OPENED_TEXT
  }
  return undefined
}

/** Registers the render hook that draws the dashboard pane; every other pane passes through to the hooks beneath. */
function registerDashboardPane(on: ModOn): void {
  on("ui.render", { component: "Pane" }, ($, e, next) => {
    if (e.requestId !== PANE_ID) {
      return next(e)
    }
    return Promise.resolve(dashboardPaneTree($.ui.resolve(e), paneHolder().state))
  })
}

/** The main session's state the hooks share: whether it is interactive and the id of its latest model turn. */
interface MainSession {
  interactive: boolean
  turnId: string | undefined
}

/**
 * The outcome of one command run: the engine's answer to its arguments, or for a bare picker command
 * the engine's answer to the arguments its dialog steps picked. Undefined when a step was dismissed.
 */
async function outcomeOfRun(
  $: ModHookContext,
  name: string,
  args: string,
  interactive: boolean,
): Promise<CommandOutcome | undefined> {
  const engineRun = (typed: string) => runCommandInEngine($, name, typed)
  if (!opensPicker(name, args, interactive)) {
    return engineRun(args)
  }
  const picked = await pickedRun(name, $, engineRun)
  if (picked === undefined) {
    return undefined
  }
  if ("reply" in picked) {
    return { ok: false, text: picked.reply }
  }
  return engineRun(picked.args)
}

/** The reply of a command the person cancelled at its dialog or a picker, which runs nothing, shown as a toast too. */
function cancelledReply($: ModHookContext, name: string): string {
  const text = `${commandLabel(name)} cancelled; nothing changed.`
  $.ui.toast(printableExcerpt(text, TOAST_CHARACTERS))
  return text
}

/**
 * The reply of one makina command run after its confirmation: the engine's or the picker's outcome,
 * shown as a toast too. Only a confirmed stop that wrote a marker aborts the session's current turn:
 * the engine answers ok only for such a stop, so an unconfirmed, refused or fully failed /makina-stop
 * never interrupts work.
 */
async function commandRunReply(
  $: ModHookContext,
  name: string,
  args: string,
  session: MainSession,
): Promise<string> {
  const runArgs = await confirmedArguments($, name, args, session.interactive)
  if (runArgs === undefined) {
    return cancelledReply($, name)
  }
  const outcome = await outcomeOfRun($, name, runArgs, session.interactive)
  if (outcome === undefined) {
    return cancelledReply($, name)
  }
  $.ui.toast(printableExcerpt(outcome.text, TOAST_CHARACTERS))
  const { confirmed } = parseConfirmation(runArgs)
  if (name === STOP_COMMAND_NAME && confirmed && outcome.ok && session.turnId !== undefined) {
    ignoreRejection($.turn.abort({ turnId: session.turnId }))
  }
  return excerpt(outcome.text, MAX_COMMAND_TEXT_CHARS)
}

/**
 * Registers each makina command's run: a factory role refuses it, an interactive bare /makina opens
 * the dashboard pane, a destructive command asks its confirmation dialog, an interactive bare
 * /makina-model or /makina-config opens its picker, and any other run goes to the engine.
 */
function registerCommandRuns(on: ModOn, session: MainSession): void {
  for (const spec of CLAUDE_COMMAND_CATALOG) {
    on("command.run", { command: spec.name }, async ($, e) => {
      // A factory role process holds no main credential, so a makina command it receives is refused here.
      if (!(await isMainChatSession($))) {
        return { text: mainChatOnlyRefusal(spec.name) }
      }
      const paneText = await paneCommandReply($, spec.name, e.args, session.interactive)
      if (paneText !== undefined) {
        return { text: paneText }
      }
      return { text: await commandRunReply($, spec.name, e.args, session) }
    })
  }
}

export const register: Register = (on) => {
  const unload = new AbortController()
  registerDashboardPane(on)
  registerProgressBand(on)
  let started = false
  // Commands start no turn of their own; the turn id is the one /makina-stop aborts.
  const session: MainSession = { interactive: false, turnId: undefined }
  on("session.start", async ($, e, next) => {
    if (!started) {
      started = true
      if (await isMainChatSession($)) {
        session.interactive = e.isInteractive
        startLoop($, unload.signal)
        registerCommands($)
        startStatusRefresh($, unload.signal)
      }
    }
    return next(e)
  })
  on("turn.start", (_context, e, next) => {
    session.turnId = e.turnId
    return next(e)
  })
  registerCommandRuns(on, session)
  on("session.end", async ($, e, next) => {
    unload.abort()
    if (await isMainChatSession($)) {
      $.ui.status(undefined)
      settleHeldPoll($, unload.signal)
    }
    return next(e)
  })
  on("tool.call", ($, e, next) => {
    // Fail closed: a bridge call whose origin is not this plugin, or unknown, is denied.
    if (isBridgeTool($, e.tool) && next.origin?.plugin !== $.plugin.name) {
      return Promise.resolve({ deny: BRIDGE_DENY_MESSAGE })
    }
    return next(e)
  })
  on("turn.step", async function* ($, e, next) {
    if (await isMainChatSession($)) {
      postFactsForStep($, e.effort)
    }
    return yield* next(e)
  })
}

export {
  applyRequest,
  BRIDGE_DENY_MESSAGE,
  DASHBOARD_PANE_OPENED_TEXT,
  MAX_DROP_REASON_CHARACTERS,
  MAX_TRANSCRIPT_LINE_CHARACTERS,
  MOD_HANDLER,
  PANE_UNREADABLE_TEXT,
  pluginMcpToolName,
  postFacts,
  refreshOpenPane,
  refreshStatus,
  SUPERSEDED_LOOP_TEXT,
  TOAST_CHARACTERS,
}
