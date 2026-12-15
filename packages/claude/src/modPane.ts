/**
 * The Claude Code mod's dashboard pane: the refresh of an open pane, the open itself, the /makina
 * command reply that opens it, and a press on a task card or a plan row; the state and its read are modPaneRead.ts's,
 * and the render hook is modPaneRender.ts's. The
 * Pane render hook here also draws the settings panel (modSettings.ts), which a bare /makina-config
 * or /makina-model opens.
 */

import { PRODUCT_NAME, SUMMARY_COMMAND_NAME } from "../../core/src/commandText.ts"
import { shownCause } from "../../core/src/errorMessage.ts"
import { ignoreRejection } from "../../core/src/noop.ts"
import { slugPattern } from "../../core/src/patterns.ts"
import {
  closeTaskDetail,
  openPlanDetail,
  openTaskDetail,
  paneLogState,
  paneTabKey,
  readOpenDetails,
  selectPaneTab,
} from "./modPaneLog.ts"
import {
  logPaneFailure,
  PANE_REFRESH_FAILED_TEXT,
  PANE_UNREADABLE_TEXT,
  paneHolder,
  paneRequest,
  refreshDashboardPane,
} from "./modPaneRead.ts"
import { settingsCommandReply } from "./modSettings.ts"
import { logDebug, toastText } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import type { PaneDetailTask } from "./paneDetailTask.ts"
import { PANE_ID, PANE_TITLE } from "./paneModel.ts"
import type { NowTaskRef } from "./paneNowButtons.tsx"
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
    progressBandHolder().paneShown = false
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
      progressBandHolder().paneShown = false
      return false
    }
  } catch (error) {
    progressBandHolder().paneShown = false
    logDebug($, `dashboard pane did not open: ${shownCause(error)}`)
    return false
  }
  progressBandHolder().paneShown = true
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
function openTaskAgent($: ModHookContext, task: PaneDetailTask): void {
  const { agentId, task: id } = task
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
      (error: unknown) => refused(shownCause(error)),
    ),
  )
}

/** Draws the changed tab state at once, then refreshes the pane from the engine and draws again. */
function refreshAndRedraw($: ModHookContext): void {
  $.ui.invalidate("ui.render")
  ignoreRejection(
    refreshDashboardPane($).then(() => {
      $.ui.invalidate("ui.render")
    }),
  )
}

/** Draws the changed tab state at once, refreshes open detail tabs without a full pane read, and redraws. */
function refreshDetailsAndRedraw($: ModHookContext): void {
  $.ui.invalidate("ui.render")
  ignoreRejection(
    readOpenDetails(paneRequest($)).then(
      () => {
        $.ui.invalidate("ui.render")
      },
      (error: unknown) => logPaneFailure($, shownCause(error)),
    ),
  )
}

function refreshTabPress($: ModHookContext): void {
  if (typeof paneHolder().state === "object") {
    refreshDetailsAndRedraw($)
    return
  }
  refreshAndRedraw($)
}

/**
 * Opens a task's detail tab in answer to a press on its card, its row or an action that opens its log,
 * and reads its log now rather than on the next refresh.
 */
function openTaskDetailPress($: ModHookContext, ref: NowTaskRef): void {
  openTaskDetail(ref)
  refreshTabPress($)
}

/**
 * Opens a plan's detail tab in answer to a press on its row or on the action that opens the plan, and
 * reads its documents now rather than on the next refresh.
 */
function openPlanDetailPress($: ModHookContext, plan: string): void {
  if (!slugPattern.test(plan)) {
    return
  }
  openPlanDetail({ plan })
  refreshTabPress($)
}

/** Focuses a detail tab, or a fixed tab, in answer to a press on its tab. */
function selectTabPress($: ModHookContext, key: string): void {
  selectPaneTab(key)
  const state = paneLogState()
  const selected = state.tabs.find((tab) => paneTabKey(tab) === key)
  if (selected === undefined) {
    $.ui.invalidate("ui.render")
    return
  }
  if ("task" in selected || typeof state.docs.get(key) !== "object") {
    refreshDetailsAndRedraw($)
    return
  }
  $.ui.invalidate("ui.render")
}

/** Closes a detail tab in answer to a press on its ×. */
function closeTabPress($: ModHookContext, key: string): void {
  closeTaskDetail(key)
  $.ui.invalidate("ui.render")
}

export {
  advancePaneSpinner,
  closeTabPress,
  DASHBOARD_PANE_OPENED_TEXT,
  openDashboardPane,
  openPlanDetailPress,
  openTaskAgent,
  openTaskDetailPress,
  paneCommandReply,
  refreshOpenPane,
  selectTabPress,
}
