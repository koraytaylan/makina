import { loadDashboardPlans } from "@makina/core/dashboard.ts"
import { dashboardLabelLimit } from "@makina/core/dashboardLayout.ts"
import { relocateTreeSelection, treeSelectionKey } from "@makina/core/dashboardTree.ts"
import type { DashboardPlan, DashboardTask } from "@makina/core/dashboardTypes.ts"
import { loadDashboardWork } from "@makina/core/dashboardWork.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import type { SyntaxStyle } from "@opentui/core"
import { onCleanup, onMount } from "solid-js"
import { orderedReload } from "./orderedReload.ts"
import { takeDashboardFocus } from "./tuiDashboardFocus.ts"
import { DashboardLayout } from "./tuiDashboardLayout.tsx"
import type {
  DashboardReload,
  DashboardSignals,
  MakinaDashboardProps,
  PlanTimeline,
} from "./tuiDashboardModel.tsx"
import { retryDashboardTask } from "./tuiDashboardRetry.ts"
import { requestDashboardStop, startDashboardRun } from "./tuiDashboardRun.tsx"
import type { DashboardSelection } from "./tuiDashboardSelection.tsx"
import {
  collapseDashboardSelection,
  createDashboardDetail,
  expandDashboardSelection,
} from "./tuiDashboardSelection.tsx"
import type { DashboardTheme } from "./tuiDashboardTheme.tsx"
import { DASHBOARD_REFRESH_INTERVAL_MS } from "./tuiDashboardTheme.tsx"
import type { DashboardTimelineNavigation } from "./tuiDashboardTimeline.tsx"

/**
 * Build the dashboard reload: every explicit reload runs (so one issued right
 * after a run or stop action observes that mutation), results publish in call
 * order (an older load finishing late never replaces a newer snapshot), nothing
 * publishes after disposal, and the selection follows its row's identity. The
 * returned promise always fulfills: a load failure is published as the header
 * error through `state.setError`, so callers need no refresh-failure handling.
 */
function dashboardReloader(options: {
  props: MakinaDashboardProps
  state: DashboardSignals
  selection: DashboardSelection
  timeline: DashboardTimelineNavigation
}): DashboardReload {
  const { props, state } = options
  return orderedReload({
    // The work never rejects: a tracker that cannot be read is said inside it and the plans stay.
    load: () => Promise.all([loadDashboardPlans(props.root), loadDashboardWork(props.root)]),
    publish: ([plans, work]) => {
      state.setWork(work)
      publishDashboardPlans({ ...options, plans })
      state.setError("")
    },
    fail: (cause) => state.setError(errorMessage(cause)),
    settled: () => state.setLoading(false),
  })
}

/**
 * Replace the plan snapshot while keeping the user's selection on the same
 * plan and row. A row that disappeared falls back to its plan's row; when the
 * plan itself is gone the index is only clamped and detail-pane state is reset,
 * so a later run action can never target a plan the user did not select. A plan
 * the run panel asked the dashboard to select (`./tuiDashboardFocus.ts`) is
 * selected instead, when this snapshot lists it.
 */
function publishDashboardPlans(options: {
  props: MakinaDashboardProps
  plans: DashboardPlan[]
  state: DashboardSignals
  selection: DashboardSelection
  timeline: DashboardTimelineNavigation
}): void {
  const { plans, state, selection, timeline } = options
  const asked = takeDashboardFocus(options.props.context)
  const previous = treeSelectionKey(state.plans(), selection.treeItems(), state.selected())
  const timelineItem = timeline.selected()
  state.setPlans(plans)
  const items = selection.treeItems()
  const askedRow = items.findIndex(
    (item) => item.kind === "plan" && state.plans()[item.planIndex]?.slug === asked,
  )
  if (asked !== undefined && askedRow >= 0) {
    state.setSelected(askedRow)
    state.setTimelineFile(undefined)
    state.setTimelineSelected(0)
    state.setFocusedPane("plans")
    return
  }
  const relocated = previous && relocateTreeSelection(state.plans(), items, previous)
  if (relocated?.exact) {
    state.setSelected(relocated.index)
    timeline.restore(timelineItem)
    return
  }
  state.setSelected(relocated?.index ?? Math.min(state.selected(), Math.max(0, items.length - 1)))
  if (previous) {
    state.setTimelineFile(undefined)
    state.setTimelineSelected(0)
    state.setFocusedPane("plans")
  }
}

function dashboardActions(options: {
  props: MakinaDashboardProps
  state: DashboardSignals
  selection: DashboardSelection
  reload: DashboardReload
}) {
  const { props, state, selection, reload } = options
  return {
    reload,
    expandSelected: () => expandDashboardSelection({ item: selection.activeItem(), state }),
    collapseSelected: () =>
      collapseDashboardSelection({
        item: selection.activeItem(),
        state,
        treeItems: selection.treeItems(),
        onClose: props.onClose,
      }),
    startOrResume: (plan: DashboardPlan) => startDashboardRun({ props, plan, reload }),
    stop: (plan: DashboardPlan) => requestDashboardStop({ props, plan, reload }),
    retryTask: (plan: DashboardPlan, task: DashboardTask) =>
      retryDashboardTask({ props, plan, task, reload }),
  }
}

function renderDashboardLayout(options: {
  props: MakinaDashboardProps
  state: DashboardSignals
  theme: DashboardTheme
  syntaxStyle: SyntaxStyle
  selection: DashboardSelection
  views: () => PlanTimeline[]
  timeline: DashboardTimelineNavigation
}) {
  const { props, state, theme, syntaxStyle, selection, views } = options
  return (
    <DashboardLayout
      options={{
        props,
        theme,
        syntaxStyle,
        plans: state.plans,
        treeItems: selection.treeItems,
        expanded: state.expanded,
        branches: state.branches,
        timeline: options.timeline,
        views,
        activeItem: selection.activeItem,
        selected: state.selected,
        focusedPane: state.focusedPane,
        setSelected: state.setSelected,
        sidebarLabelLimit: () => dashboardLabelLimit(props.panelWidth),
        work: state.work,
        showWork: state.showWork,
        detail: createDashboardDetail({
          plans: state.plans,
          work: state.work,
          showWork: state.showWork,
          current: selection.current,
          currentFile: selection.currentFile,
          activeItem: selection.activeItem,
          loading: state.loading,
          error: state.error,
          views,
        }),
        error: state.error,
        current: selection.current,
      }}
    />
  )
}

/** Start polling when mounted and clear the interval on component teardown. */
function refreshDashboardPeriodically(reload: DashboardReload): void {
  onMount(() => {
    ignoreRejection(reload())
    const timer = setInterval(
      () => ignoreRejection(reload({ poll: true })),
      DASHBOARD_REFRESH_INTERVAL_MS,
    )
    onCleanup(() => clearInterval(timer))
  })
}

export { dashboardActions, dashboardReloader, refreshDashboardPeriodically, renderDashboardLayout }
