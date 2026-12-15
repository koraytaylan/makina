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

/** Separate root scope of the pending focus request so callers in another repo do not consume it. */
const DASHBOARD_FOCUS_ROOT_STORAGE_KEY = "makina.dashboard.focus-root"

/** How long a request to select a plan waits for the dashboard to open and load its plans. */
const DASHBOARD_FOCUS_GRACE_MS = 30_000

/** The request: the plan's slug and when it was asked for. */
interface DashboardFocus {
  plan: string | undefined
  at: number | undefined
}

/** Optional owning repository root for the active focus request. */
interface DashboardFocusRoot {
  root: string | undefined
}

/** No request. */
const NO_FOCUS: DashboardFocus = { plan: undefined, at: undefined }

function clearDashboardFocus(
  update: (recipe: (draft: DashboardFocus) => void) => void,
  updateRoot: (recipe: (draft: DashboardFocusRoot) => void) => void,
): void {
  update((draft) => {
    draft.plan = undefined
    draft.at = undefined
  })
  updateRoot((draft) => {
    draft.root = undefined
  })
}

/** Ask the dashboard to select `plan` (scoped to `root` when provided) the next time it loads its plans. */
function askDashboardToSelect(context: TuiContext, plan: string, root?: string): void {
  const [, update] = context.storage.memory<DashboardFocus>(DASHBOARD_FOCUS_STORAGE_KEY, {
    initial: { ...NO_FOCUS },
  })
  const [, updateRoot] = context.storage.memory<DashboardFocusRoot>(
    DASHBOARD_FOCUS_ROOT_STORAGE_KEY,
    { initial: { root: undefined } },
  )
  update((draft) => {
    draft.plan = plan
    draft.at = Date.now()
  })
  updateRoot((draft) => {
    draft.root = root
  })
}

/** The plan the dashboard was asked to select for `root`, if fresh; stale requests are cleared, other roots kept. */
function takeDashboardFocus(context: TuiContext, root?: string): string | undefined {
  const [request, update] = context.storage.memory<DashboardFocus>(DASHBOARD_FOCUS_STORAGE_KEY, {
    initial: { ...NO_FOCUS },
  })
  const [requestRoot, updateRoot] = context.storage.memory<DashboardFocusRoot>(
    DASHBOARD_FOCUS_ROOT_STORAGE_KEY,
    { initial: { root: undefined } },
  )
  const { plan, at } = request
  if (plan === undefined) {
    return undefined
  }
  if (at === undefined || Date.now() - at > DASHBOARD_FOCUS_GRACE_MS) {
    clearDashboardFocus(update, updateRoot)
    return undefined
  }
  if (requestRoot.root !== undefined && root !== undefined && requestRoot.root !== root) {
    return undefined
  }
  clearDashboardFocus(update, updateRoot)
  return plan
}

export {
  askDashboardToSelect,
  DASHBOARD_FOCUS_GRACE_MS,
  DASHBOARD_FOCUS_ROOT_STORAGE_KEY,
  DASHBOARD_FOCUS_STORAGE_KEY,
  DASHBOARD_OPEN_COMMAND_ID,
  takeDashboardFocus,
}
