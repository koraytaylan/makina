import { loadDashboardPlan, loadDashboardPlans } from "@makina/core/dashboard.ts"
import { dashboardLabelLimit } from "@makina/core/dashboardLayout.ts"
import { onTrackerRefresh } from "@makina/core/dashboardTracker.ts"
import { relocateTreeSelection, treeSelectionKey } from "@makina/core/dashboardTree.ts"
import type { DashboardPlan, DashboardTask } from "@makina/core/dashboardTypes.ts"
import { loadDashboardWork } from "@makina/core/dashboardWork.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import type { SyntaxStyle } from "@opentui/core"
import { batch, createEffect, createResource, onCleanup, onMount, untrack } from "solid-js"
import { orderedReload } from "./orderedReload.ts"
import { takeDashboardFocus } from "./tuiDashboardFocus.ts"
import { DashboardLayout } from "./tuiDashboardLayout.tsx"
import type {
  DashboardReload,
  DashboardSignals,
  MakinaDashboardProps,
  PlanTimeline,
} from "./tuiDashboardModel.tsx"
import { requestDashboardStop, startDashboardRun } from "./tuiDashboardRun.tsx"
import type { DashboardSelection } from "./tuiDashboardSelection.tsx"
import {
  collapseDashboardSelection,
  createDashboardDetail,
  expandDashboardSelection,
} from "./tuiDashboardSelection.tsx"
import type { DashboardTheme } from "./tuiDashboardTheme.tsx"
import {
  DASHBOARD_IDLE_REFRESH_INTERVAL_MS,
  DASHBOARD_REFRESH_INTERVAL_MS,
} from "./tuiDashboardTheme.tsx"
import type { DashboardTimelineNavigation } from "./tuiDashboardTimeline.tsx"

interface DashboardReader {
  props: MakinaDashboardProps
  state: DashboardSignals
  selection: DashboardSelection
  timeline: DashboardTimelineNavigation
}

/** A newly selected summary needs only its own documents. Discard a late read on navigation or reload. */
function loadVisibleDetails(options: DashboardReader): void {
  const { state, selection, props } = options
  const [detail] = createResource(selection.pending, (plan) =>
    loadDashboardPlan(props.root, plan.slug),
  )
  createEffect(() => {
    const plan = selection.pending()
    if (detail.error) {
      state.setError(errorMessage(detail.error))
    } else if (plan && detail.state === "ready") {
      const loaded = detail()
      if (loaded && !loaded.staged && loaded.slug === plan.slug) {
        const plans = state.plans().with(state.plans().indexOf(plan), loaded)
        untrack(() => publishDashboardPlans({ ...options, plans }))
      }
    }
  })
}

/**
 * Build the dashboard reload: every explicit reload runs (so one issued right
 * after a run or stop action observes that mutation), results publish in call
 * order (an older load finishing late never replaces a newer snapshot), nothing
 * publishes after disposal, and the selection follows its row's identity. The
 * returned promise always fulfills: a load failure is published as the header
 * error through `state.setError`, so callers need no refresh-failure handling.
 */
function dashboardReloader(options: DashboardReader): DashboardReload {
  const { props, state } = options
  loadVisibleDetails(options)
  let previous: DashboardPlan[] = []
  return orderedReload({
    // The work never rejects: a tracker that cannot be read is said inside it and the plans stay.
    load: (poll) =>
      Promise.all([
        loadDashboardPlans(props.root, {
          previous,
          ...(poll && { passiveAt: Date.now() }),
          taskDetails: new Set(options.selection.visible().map((plan) => plan.slug)),
        }),
        loadDashboardWork(props.root, { background: true }),
      ]),
    publish: ([plans, work]) => {
      previous = plans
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
function publishDashboardPlans(options: DashboardReader & { plans: DashboardPlan[] }): void {
  const { plans, state, selection, timeline } = options
  batch(() => {
    const asked = takeDashboardFocus(options.props.context, options.props.root)
    const previous = treeSelectionKey(state.plans(), selection.treeItems(), state.selected())
    const timelineItem = timeline.selected()
    state.setPlans(plans)
    const items = selection.treeItems()
    const askedRow = items.findIndex(
      (item) => item.kind === "plan" && state.plans()[item.planIndex]?.slug === asked,
    )
    if (askedRow >= 0) {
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
  })
}

function dashboardActions(
  options: Omit<DashboardReader, "timeline"> & { reload: DashboardReload },
) {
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
      startDashboardRun({ props, plan, reload, retryTask: task.id }),
  }
}

function renderDashboardLayout(options: {
  props: MakinaDashboardProps
  state: DashboardSignals
  theme: () => DashboardTheme
  syntaxStyle: () => SyntaxStyle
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

function hasActiveDashboardRun(plans: readonly DashboardPlan[]): boolean {
  return plans.some(
    (plan) =>
      plan.execution === "running" ||
      plan.execution === "starting" ||
      plan.execution === "repairing" ||
      plan.execution === "stop requested",
  )
}

function resetDashboardState(state: DashboardSignals): void {
  batch(() => {
    state.setPlans([])
    state.setWork(undefined)
    state.setShowWork(false)
    state.setSelected(0)
    state.setExpanded([])
    state.setBranches([])
    state.setTimelineSelected(0)
    state.setTimelineFile(undefined)
    state.setCollapsedWorkstreams([])
    state.setFocusedPane("plans")
    state.setLoading(true)
    state.setError("")
  })
}

function dashboardPollDelay(state: DashboardSignals | undefined): number {
  if (
    state === undefined ||
    state.loading() ||
    state.error() !== "" ||
    hasActiveDashboardRun(state.plans())
  ) {
    return DASHBOARD_REFRESH_INTERVAL_MS
  }
  return DASHBOARD_IDLE_REFRESH_INTERVAL_MS
}

function watchDashboardRoot(
  root: () => string,
  state: DashboardSignals,
  onChange: () => void,
): void {
  let previousRoot = root()
  createEffect(() => {
    const nextRoot = root()
    if (nextRoot === previousRoot) {
      return
    }
    previousRoot = nextRoot
    untrack(() => {
      resetDashboardState(state)
      onChange()
    })
  })
}

/** Start adaptive polling when mounted, reset on root changes, and clear pending timers on teardown. */
function refreshDashboardPeriodically(
  reload: DashboardReload,
  state?: DashboardSignals,
  root?: () => string,
): void {
  let mounted = false
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const scheduleNext = (): void => {
    if (!mounted || disposed) {
      return
    }
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    timer = setTimeout(() => {
      if (disposed) {
        return
      }
      ignoreRejection(reload({ poll: true }).finally(scheduleNext))
    }, dashboardPollDelay(state))
  }
  if (root !== undefined && state !== undefined) {
    watchDashboardRoot(root, state, () => {
      reload.invalidate()
      scheduleNext()
      ignoreRejection(reload())
    })
  }
  onMount(() => {
    mounted = true
    onCleanup(
      onTrackerRefresh((changed) => {
        if (changed === root?.()) {
          ignoreRejection(reload())
        }
      }),
    )
    onCleanup(() => {
      disposed = true
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    })
    scheduleNext()
    ignoreRejection(reload())
  })
}

export { dashboardActions, dashboardReloader, refreshDashboardPeriodically, renderDashboardLayout }
