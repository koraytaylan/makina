/**
 * The Claude Code mod's dashboard pane: its state holder, the engine model it reads on each refresh,
 * the transcript lines for a failed refresh, and the /makina command reply that opens the pane.
 */

import { PRODUCT_NAME, SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { plainCauseText } from "../errorMessage.ts"
import { printableExcerpt } from "../excerpt.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "./commandCatalog.ts"
import { dashboardPaneTree, type PaneState } from "./dashboardPaneView.tsx"
import { reportedText } from "./modLoopDelivery.ts"
import { engineCommandOutcome, logTranscript, TOAST_CHARACTERS } from "./modSupport.ts"
import type { ModHookContext, ModOn } from "./modTypes.js"
import { PANE_ID, PANE_REQUEST_ARGUMENT, PANE_TITLE, parsePaneModel } from "./paneModel.ts"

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

export {
  DASHBOARD_PANE_OPENED_TEXT,
  PANE_UNREADABLE_TEXT,
  paneCommandReply,
  refreshOpenPane,
  registerDashboardPane,
}
