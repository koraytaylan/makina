/**
 * The Claude Code mod's dashboard pane: the refresh of an open pane, the open itself, the /makina
 * command reply that opens it, and a press on a task card; the state and its read are modPaneRead.ts's,
 * and the render hook is modPaneRender.ts's. The
 * Pane render hook here also draws the settings panel (modSettings.ts), which a bare /makina-config
 * or /makina-model opens.
 */

import { PRODUCT_NAME, SUMMARY_COMMAND_NAME } from "../../core/src/commandText.ts"
import { plainCauseText } from "../../core/src/errorMessage.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import { closeTaskDetail, openTaskDetail, selectPaneTab } from "./modPaneLog.ts"
import {
  logPaneFailure,
  PANE_REFRESH_FAILED_TEXT,
  PANE_UNREADABLE_TEXT,
  paneHolder,
  refreshDashboardPane,
} from "./modPaneRead.ts"
import { settingsCommandReply } from "./modSettings.ts"
import { logDebug, toastText } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { PANE_ID, PANE_TITLE, type PaneTask } from "./paneModel.ts"
import { progressBandHolder } from "./progressBandHook.ts"

/** The line /makina answers once the dashboard pane is drawn. */
const DASHBOARD_PANE_OPENED_TEXT = `${PANE_TITLE} dashboard pane is open.`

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

/**
 * Opens a task's detail tab in answer to a press on its row, and reads its log now rather than on the
 * next refresh. A task without a plan slug names nothing a log can be read by, so its press does nothing.
 */
function openTaskDetailPress($: ModHookContext, task: PaneTask): void {
  if (task.plan === undefined) {
    return
  }
  openTaskDetail({ plan: task.plan, task: task.id })
  ignoreRejection(refreshDashboardPane($))
}

/** Focuses a detail tab, or the run tab, in answer to a press on its tab. */
function selectTabPress($: ModHookContext, key: string): void {
  selectPaneTab(key)
  ignoreRejection(refreshDashboardPane($))
}

/** Closes a detail tab in answer to a press on its ×. */
function closeTabPress($: ModHookContext, key: string): void {
  closeTaskDetail(key)
  ignoreRejection(refreshDashboardPane($))
}

export {
  advancePaneSpinner,
  closeTabPress,
  DASHBOARD_PANE_OPENED_TEXT,
  openDashboardPane,
  openTaskAgent,
  openTaskDetailPress,
  paneCommandReply,
  refreshOpenPane,
  selectTabPress,
}
