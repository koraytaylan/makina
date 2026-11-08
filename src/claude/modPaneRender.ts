/**
 * The Claude Code mod's Pane render hook: it draws the dashboard pane from the state modPaneRead.ts holds,
 * with a task card's press opening its agent, a plan button's press running its plan action and a
 * failed task's retry button retrying it, and it draws the settings panel (modSettings.ts), which a
 * bare /makina-config or /makina-model opens. It lives apart from modPane.ts, so the press it reaches,
 * which waits on the bridge, imports no module that imports it back.
 */

import { DEFAULT_PANE_COLUMNS, dashboardPaneTree } from "./dashboardPaneView.tsx"
import { openTaskAgent } from "./modPane.ts"
import { paneHolder } from "./modPaneRead.ts"
import { openPlanAction, openTaskRetry } from "./modPlanActions.ts"
import { drawSettingsPane } from "./modSettings.ts"
import type { ModOn, ModUiRender } from "./modTypes.js"
import { PANE_ID } from "./paneModel.ts"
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
        planAction: (plan) => openPlanAction($, plan),
        retryTask: (task) => openTaskRetry($, task),
      }),
    )
  })
}

export { registerDashboardPane }
