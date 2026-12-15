import { checkoutRoot } from "@makina/core/dashboard.ts"
import { detailContentWidth } from "@makina/core/dashboardLayout.ts"
import { TASK_STATUS_WIDTH } from "@makina/core/dashboardTaskStatus.ts"
import { timelineView } from "@makina/core/dashboardWaves.ts"
import { useRenderer } from "@opentui/solid"
import { createMemo, createResource, Show } from "solid-js"
import { invokingLocation } from "./tuiCommand.ts"
import { registerDashboardKeys } from "./tuiDashboardKeys.tsx"
import type { MakinaDashboardProps } from "./tuiDashboardModel.tsx"
import { createDashboardSignals } from "./tuiDashboardModel.tsx"
import { dashboardSelection } from "./tuiDashboardSelection.tsx"
import {
  dashboardActions,
  dashboardReloader,
  refreshDashboardPeriodically,
  renderDashboardLayout,
} from "./tuiDashboardState.tsx"
import { dashboardSyntax, dashboardTheme } from "./tuiDashboardTheme.tsx"
import { dashboardTimelineNavigation } from "./tuiDashboardTimeline.tsx"

/** Render periodically refreshed plan state with run/resume and confirmed immediate-stop actions. */
function MakinaDashboard(props: MakinaDashboardProps) {
  const renderer = useRenderer()
  const state = createDashboardSignals()
  const views = createMemo(() =>
    state
      .plans()
      .map((plan) =>
        timelineView(plan.tasks, detailContentWidth(props.panelWidth) - TASK_STATUS_WIDTH),
      ),
  )
  const selection = dashboardSelection({ ...state, views })
  const timeline = dashboardTimelineNavigation({ state, selection, views })
  const reload = dashboardReloader({ props, state, selection, timeline })
  refreshDashboardPeriodically(reload, state, () => props.root)
  const actions = dashboardActions({ props, state, selection, reload })
  registerDashboardKeys({
    props,
    timeline,
    current: selection.current,
    activeItem: selection.activeItem,
    currentTask: selection.currentTask,
    treeItems: selection.treeItems,
    hasWork: () => state.work() !== undefined,
    showWork: state.showWork,
    toggleWork: () => state.setShowWork((shown) => !shown),
    focusedPane: state.focusedPane,
    setFocusedPane: state.setFocusedPane,
    setSelected: state.setSelected,
    ...actions,
  })
  return renderDashboardLayout({
    props,
    state,
    theme: dashboardTheme(props.context),
    syntaxStyle: dashboardSyntax(props.context, renderer),
    selection,
    views,
    timeline,
  })
}

/**
 * Mount the dashboard at the checkout root that owns `.makina` state. Dashboard
 * sessions are created at that root; only the fallback location (no session
 * found) is resolved, keeping a non-repository directory as-is.
 */
function DashboardPanel(props: Omit<MakinaDashboardProps, "root">) {
  const sessionDirectory = () => props.context.data.session.get(props.sessionID)?.location.directory
  const [fallbackRoot] = createResource(
    () => {
      if (sessionDirectory() === undefined) {
        return invokingLocation(props.context).directory
      }
    },
    (directory) => checkoutRoot(directory).catch(() => directory),
  )
  const root = () => sessionDirectory() ?? fallbackRoot()
  return (
    <Show when={root()}>
      {(value) => (
        <MakinaDashboard
          root={value()}
          sessionID={props.sessionID}
          panelWidth={props.panelWidth}
          focused={props.focused}
          onClose={props.onClose}
          context={props.context}
        />
      )}
    </Show>
  )
}

export { DashboardPanel, MakinaDashboard }
