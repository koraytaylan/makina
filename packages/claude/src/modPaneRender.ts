/**
 * The Claude Code mod's Pane render hook: it draws the dashboard pane from the state modPaneRead.ts holds,
 * with a press on a card or a row opening its task's detail, an action button running its action, an
 * agent button opening the task's agent and a plan button running its plan action, and it draws the
 * settings panel (modSettings.ts), which a bare /makina-config or /makina-model opens. It lives apart from modPane.ts, so the press it reaches,
 * which waits on the bridge, imports no module that imports it back.
 */

import {
  DEFAULT_PANE_COLUMNS,
  dashboardPaneTree,
  type PaneShown,
  type PaneState,
} from "./dashboardPaneView.tsx"
import {
  closeTabPress,
  openPlanDetailPress,
  openTaskAgent,
  openTaskDetailPress,
  selectTabPress,
} from "./modPane.ts"
import type { HeldDocs } from "./modPaneDocs.ts"
import {
  type HeldLog,
  type PaneLogState,
  type PaneTabRef,
  paneLogState,
  paneTabKey,
} from "./modPaneLog.ts"
import { paneHolder } from "./modPaneRead.ts"
import { openNowAction, openPlanAction } from "./modPlanActions.ts"
import { drawSettingsPane } from "./modSettings.ts"
import type { ModHookContext, ModOn, ModUiRender } from "./modTypes.js"
import { detailPlanOf, planTabLabel } from "./paneDetailPlan.ts"
import { detailTaskOf } from "./paneDetailTask.ts"
import type { PaneDetail, PaneDetailLog, PaneDetailTab } from "./paneDetailView.tsx"
import { PANE_ID } from "./paneModel.ts"
import type { PaneDetailDocs } from "./panePlanDocView.tsx"
import { SETTINGS_PANE_ID } from "./settingsPane.ts"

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

/** The log a detail shows: its lines, its failure, or nothing while it is read for the first time. */
function logOf(read: HeldLog | string | undefined): PaneDetailLog | undefined {
  if (read === undefined) {
    return undefined
  }
  if (typeof read === "string") {
    return { error: read }
  }
  return { lines: read.lines }
}

/** The documents a plan's tab shows: its lines, its failure, or nothing while they are read for the first time. */
function docsOf(read: HeldDocs | string | undefined): PaneDetailDocs | undefined {
  if (read === undefined) {
    return undefined
  }
  if (typeof read === "string") {
    return { error: read }
  }
  return { lines: read.lines }
}

/** The tab strip's entry for an open detail: a task's id, or a plan's number. */
function tabOf(ref: PaneTabRef): PaneDetailTab {
  if ("task" in ref) {
    return { key: paneTabKey(ref), label: ref.task, closable: true }
  }
  return { key: paneTabKey(ref), label: planTabLabel(ref.plan), closable: true }
}

/** What the active detail tab shows: a plan's header and documents, or the task the view still lists and its log. */
function activeDetailOf(
  shown: PaneShown,
  logs: PaneLogState,
): Pick<PaneDetail, "task" | "log" | "plan" | "docs"> {
  const { active } = logs
  const ref = logs.tabs.find((open) => paneTabKey(open) === active)
  if (ref === undefined) {
    return {}
  }
  if ("task" in ref) {
    return { task: detailTaskOf(shown.now, ref.plan, ref.task), log: logOf(logs.logs.get(active)) }
  }
  return { plan: detailPlanOf(shown.plans, ref.plan), docs: docsOf(logs.docs.get(active)) }
}

/** The tab strip's presses and the open details the pane draws, or none while the pane shows no view. */
function paneDetailOf(
  state: PaneState,
  logs: PaneLogState,
  $: ModHookContext,
): PaneDetail | undefined {
  if (typeof state !== "object") {
    return undefined
  }
  const { active } = logs
  return {
    tabs: logs.tabs.map(tabOf),
    active,
    ...activeDetailOf(state, logs),
    onSelect: (key) => selectTabPress($, key),
    onClose: (key) => closeTabPress($, key),
  }
}

/**
 * Registers the render hook that draws the dashboard pane and the settings panel; every other pane
 * passes through to the hooks beneath. A press on a plan row's button runs its plan action.
 */
function registerDashboardPane(on: ModOn): void {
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
        openDetail: (ref) => openTaskDetailPress($, ref),
        openPlan: (plan) => openPlanDetailPress($, plan),
        detail: paneDetailOf(state, paneLogState(), $),
        planAction: (plan) => openPlanAction($, plan),
        action: (action) => openNowAction($, action),
      }),
    )
  })
}

export { registerDashboardPane }
