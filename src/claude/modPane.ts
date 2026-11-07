/**
 * The Claude Code mod's dashboard pane: its state holder, the engine model it reads on each refresh,
 * the debug lines for a failed refresh, and the /makina command reply that opens the pane. The
 * Pane render hook here also draws the settings panel (modSettings.ts), which a bare /makina-config
 * or /makina-model opens.
 */

import { PRODUCT_NAME, SUMMARY_COMMAND_NAME } from "../commandText.ts"
import { plainCauseText } from "../errorMessage.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { ignoreRejection } from "../noop.ts"
import { commandLabel, MOD_REQUEST_COMMAND_NAME } from "./commandCatalog.ts"
import { DEFAULT_PANE_COLUMNS, dashboardPaneTree, type PaneState } from "./dashboardPaneView.tsx"
import { reportedText } from "./modLoopDelivery.ts"
import {
  type HeldPlans,
  NO_HELD_PLANS,
  PANE_DATA_UNREADABLE_TEXT,
  readPlanRows,
} from "./modPanePlans.ts"
import { drawSettingsPane, settingsCommandReply } from "./modSettings.ts"
import { engineCommandOutcome, logDebug, toastText } from "./modSupport.ts"
import type { ModHookContext, ModOn, ModUiRender } from "./modTypes.js"
import {
  PANE_ID,
  PANE_REQUEST_ARGUMENT,
  PANE_TITLE,
  type PaneModel,
  type PaneTask,
  parsePaneModel,
} from "./paneModel.ts"
import type { PanePlan } from "./panePlanModel.ts"
import { progressBandHolder } from "./progressBandHook.ts"
import { SETTINGS_PANE_ID } from "./settingsPane.ts"

/**
 * Registry name of the pane state the dashboard render hook draws, shared by the command and the
 * refresh tick. A holder of an earlier shape stays behind under its own name across a plugin reload,
 * so this name changes with the holder's or the model's shape.
 */
const DASHBOARD_PANE_REGISTRY_NAME = "claudeDashboardPaneState"

/** The line /makina answers once the dashboard pane is drawn. */
const DASHBOARD_PANE_OPENED_TEXT = `${PANE_TITLE} dashboard pane is open.`

/** The line the pane shows when the engine's pane model cannot be read. */
const PANE_UNREADABLE_TEXT = `${PRODUCT_NAME}: dashboard data could not be read`

/** The debug sentence for a pane refresh that failed; the raw error stays out of it. */
const PANE_REFRESH_FAILED_TEXT = "the dashboard pane could not be refreshed"

/** What a failure line calls the pane's internal request, in place of the request command's name. */
const PANE_REQUEST_LABEL = "the dashboard request"

/** What one read of the engine's pane came to: the model to draw and the plan rows it holds. */
interface PaneRead {
  readonly model: PaneModel
  readonly plans: HeldPlans
}

/**
 * The pane state holder: the registry keeps it across reloads, so a reloaded module still draws the pane.
 * `failure` is the text of the last failure the pane logged, cleared by a success, so a run of identical
 * failures on the refresh tick writes one debug line. `frame` counts refresh ticks, and picks the
 * spinner frame the pane draws. `plans` holds the plan rows last read whole, and `reading` numbers the
 * reads, so a read a newer one overtook changes nothing.
 */
interface PaneHolder {
  state: PaneState
  failure: string | undefined
  frame: number
  plans: HeldPlans
  reading: number
}

/** The shared pane state the render hook draws and the command and refresh tick fill. */
function paneHolder(): PaneHolder {
  return reloadSafeRegistry(
    DASHBOARD_PANE_REGISTRY_NAME,
    (): PaneHolder => ({
      state: undefined,
      failure: undefined,
      frame: 0,
      plans: NO_HELD_PLANS,
      reading: 0,
    }),
  )
}

/** The debug line of a failed read; its detail never shows the internal request command. */
function readFailure(detail: string): string {
  return `${PANE_REFRESH_FAILED_TEXT}: ${detail.replaceAll(commandLabel(MOD_REQUEST_COMMAND_NAME), PANE_REQUEST_LABEL)}`
}

/** Reads the engine's pane model and any plan rows it changed, or says why it could not be read. */
async function readPaneModel($: ModHookContext, held: HeldPlans): Promise<PaneRead | string> {
  const request = (args: string) => engineCommandOutcome($, MOD_REQUEST_COMMAND_NAME, args)
  try {
    const outcome = await request(PANE_REQUEST_ARGUMENT)
    if (!outcome.ok) {
      return readFailure(outcome.text)
    }
    const model = parsePaneModel(outcome.text)
    if (model === undefined) {
      return readFailure(PANE_DATA_UNREADABLE_TEXT)
    }
    const plans = await readPlanRows(request, model.plans, held)
    if (typeof plans === "string") {
      return readFailure(plans)
    }
    return { model: { ...model, plans: { ...model.plans, rows: plans.rows } }, plans }
  } catch {
    return PANE_REFRESH_FAILED_TEXT
  }
}

/**
 * Reads the engine's pane model into the pane state and returns why it could not be read, or undefined
 * once it was. A refused, failed or unreadable reply shows the unavailable line, so a stale model is
 * never drawn as current. A read that a newer one overtook leaves the pane to it.
 */
async function readDashboardPane($: ModHookContext): Promise<string | undefined> {
  const holder = paneHolder()
  holder.reading += 1
  const { reading } = holder
  const read = await readPaneModel($, holder.plans)
  if (holder.reading !== reading) {
    return undefined
  }
  if (typeof read === "string") {
    holder.state = PANE_UNREADABLE_TEXT
    return read
  }
  holder.plans = read.plans
  holder.state = read.model
  return undefined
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

/** Logs a pane failure, a routine one, to debug unless it repeats the failure logged last. */
function logPaneFailure($: ModHookContext, text: string): void {
  const holder = paneHolder()
  if (holder.failure === text) {
    return
  }
  holder.failure = text
  logDebug($, reportedText(text))
}

/**
 * Re-reads the dashboard pane's model while the pane is placed. A failure to list the panes is
 * logged like any other pane failure, since the refresh has no caller to report it to.
 */
async function refreshOpenPane($: ModHookContext, signal: AbortSignal): Promise<void> {
  try {
    const pane = (await $.ui.panes()).find((listed) => listed.id === PANE_ID)
    progressBandHolder().paneShown = pane?.isPlaced === true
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
 * Opens the dashboard pane and fills it. False when the pane is not drawn (an unplaced or refused
 * open, whose cause goes to debug), so a bare /makina prints its text summary instead.
 */
async function openDashboardPane($: ModHookContext): Promise<boolean> {
  try {
    const { isPlaced } = await $.ui.open({ id: PANE_ID, title: PANE_TITLE })
    if (!isPlaced) {
      return false
    }
  } catch (error) {
    logDebug($, `dashboard pane did not open: ${plainCauseText(error)}`)
    return false
  }
  await refreshDashboardPane($)
  $.ui.invalidate("ui.render")
  return true
}

/**
 * The reply of an interactive bare command that drew its pane: /makina's dashboard, or the settings
 * panel of /makina-config and /makina-model. Undefined where the engine answers instead: any other
 * command, a non-interactive session, an argument, or a pane not drawn.
 */
async function paneCommandReply(
  $: ModHookContext,
  name: string,
  args: string,
  interactive: boolean,
): Promise<string | undefined> {
  if (!interactive || args.trim() !== "") {
    return undefined
  }
  if (name !== SUMMARY_COMMAND_NAME) {
    return settingsCommandReply($, name)
  }
  if (await openDashboardPane($)) {
    $.ui.toast(toastText(DASHBOARD_PANE_OPENED_TEXT))
    return DASHBOARD_PANE_OPENED_TEXT
  }
  return undefined
}

/** Advances the pane's spinner one frame; the refresh tick calls it once per tick. */
function advancePaneSpinner(): void {
  paneHolder().frame += 1
}

/** Puts a task's agent in the main view, in answer to the person's press; a refusal is told as a toast naming the task. */
function openTaskAgent($: ModHookContext, task: PaneTask): void {
  const { agentId, id } = task
  if (agentId === undefined) {
    return
  }
  const refused = (reason: string): void => {
    $.ui.toast(toastText(`${PRODUCT_NAME}: the agent of task ${id} did not open: ${reason}`))
  }
  ignoreRejection(
    $.ui.view({ agentId }).then(
      ({ deny }) => {
        if (deny !== undefined) {
          refused(deny)
        }
      },
      (error: unknown) => refused(plainCauseText(error)),
    ),
  )
}

/** The pane body's width in cells as the surface reports it, or the default width when it does not. */
function paneColumns(e: ModUiRender): number {
  const columns = e.props?.bodyColumns
  if (typeof columns === "number" && Number.isFinite(columns)) {
    return columns
  }
  return DEFAULT_PANE_COLUMNS
}

/** The rows of a docked pane's body, or undefined when the surface does not say or the frame fits the tree. */
function dockedRows(e: ModUiRender): number | undefined {
  const rows = e.props?.scroll?.bodyRows
  if (e.props?.placement === "dock" && typeof rows === "number" && Number.isFinite(rows)) {
    return rows
  }
  return undefined
}

/**
 * Registers the render hook that draws the dashboard pane and the settings panel; every other pane
 * passes through to the hooks beneath. A press on a plan row's button runs `planAction`.
 */
function registerDashboardPane(
  on: ModOn,
  planAction: ($: ModHookContext, plan: PanePlan) => void,
): void {
  on("ui.render", { component: "Pane" }, ($, e, next) => {
    if (e.requestId === SETTINGS_PANE_ID) {
      return Promise.resolve(drawSettingsPane($, e))
    }
    if (e.requestId !== PANE_ID) {
      return next(e)
    }
    const { state, frame } = paneHolder()
    return Promise.resolve(
      dashboardPaneTree($.ui.resolve(e), state, {
        frame,
        columns: paneColumns(e),
        rows: dockedRows(e),
        openAgent: (task) => openTaskAgent($, task),
        planAction: (plan) => planAction($, plan),
      }),
    )
  })
}

export {
  advancePaneSpinner,
  DASHBOARD_PANE_OPENED_TEXT,
  DASHBOARD_PANE_REGISTRY_NAME,
  openDashboardPane,
  openTaskAgent,
  PANE_UNREADABLE_TEXT,
  paneCommandReply,
  refreshDashboardPane,
  refreshOpenPane,
  registerDashboardPane,
}
