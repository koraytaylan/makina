/**
 * What the run panel hands the dashboard when a press on `open the plan` opens it: the id of the
 * command that opens it, and the plan to select, kept in the host's memory storage until the
 * dashboard's next plan load takes it. An entry nobody took within a short window is stale (the
 * dashboard could not open) and is dropped, so a later open never selects a plan nobody asked for then.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"

/** The keymap command that opens the dashboard in its own session. */
const DASHBOARD_OPEN_COMMAND_ID = "makina.dashboard.open"

/** Where the plan the dashboard is asked to select is remembered until the TUI exits or the dashboard takes it. */
const DASHBOARD_FOCUS_STORAGE_KEY = "makina.dashboard.focus-plan"

/** How long a request to select a plan waits for the dashboard to open and load its plans. */
const DASHBOARD_FOCUS_GRACE_MS = 30_000

/** The request: the plan's slug and when it was asked for. */
interface DashboardFocus {
  plan: string | undefined
  at: number | undefined
}

/** No request. */
const NO_FOCUS: DashboardFocus = { plan: undefined, at: undefined }

/** Ask the dashboard to select `plan` the next time it loads its plans. */
function askDashboardToSelect(context: TuiContext, plan: string): void {
  const [, update] = context.storage.memory<DashboardFocus>(DASHBOARD_FOCUS_STORAGE_KEY, {
    initial: { ...NO_FOCUS },
  })
  update((draft) => {
    draft.plan = plan
    draft.at = Date.now()
  })
}

/** The plan the dashboard was asked to select, if the request is still fresh; the request is cleared either way. */
function takeDashboardFocus(context: TuiContext): string | undefined {
  const [request, update] = context.storage.memory<DashboardFocus>(DASHBOARD_FOCUS_STORAGE_KEY, {
    initial: { ...NO_FOCUS },
  })
  const { plan, at } = request
  if (plan === undefined) {
    return undefined
  }
  update((draft) => {
    draft.plan = undefined
    draft.at = undefined
  })
  if (at === undefined || Date.now() - at > DASHBOARD_FOCUS_GRACE_MS) {
    return undefined
  }
  return plan
}

export {
  askDashboardToSelect,
  DASHBOARD_FOCUS_GRACE_MS,
  DASHBOARD_FOCUS_STORAGE_KEY,
  DASHBOARD_OPEN_COMMAND_ID,
  takeDashboardFocus,
}
