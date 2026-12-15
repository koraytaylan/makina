import { canRequestStop } from "@makina/core/dashboardRun.ts"
import type { TreeItem } from "@makina/core/dashboardTree.ts"
import type { DashboardPlan, DashboardTask } from "@makina/core/dashboardTypes.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import type { DashboardReload, MakinaDashboardProps } from "./tuiDashboardModel.tsx"
import { retryableTask } from "./tuiDashboardRetry.ts"
import type { DashboardTimelineNavigation } from "./tuiDashboardTimeline.tsx"

/** Live selection and lifecycle actions consumed by dashboard key bindings. */
interface DashboardKeyOptions {
  timeline: DashboardTimelineNavigation
  props: MakinaDashboardProps
  current: () => DashboardPlan | undefined
  activeItem: () => TreeItem | undefined
  currentTask: () => DashboardTask | undefined
  treeItems: () => TreeItem[]
  reload: DashboardReload
  /** Whether the settings name a tracker whose work the detail pane can show. */
  hasWork: () => boolean
  showWork: () => boolean
  toggleWork: () => void
  startOrResume: (plan: DashboardPlan) => Promise<void>
  stop: (plan: DashboardPlan) => Promise<void>
  retryTask: (plan: DashboardPlan, task: DashboardTask) => Promise<void>
  expandSelected: () => void
  collapseSelected: () => void
  focusedPane: () => "plans" | "details"
  setFocusedPane: (
    value: "plans" | "details" | ((previous: "plans" | "details") => "plans" | "details"),
  ) => unknown
  setSelected: (value: number | ((previous: number) => number)) => unknown
}

function registerDashboardKeys(options: DashboardKeyOptions): void {
  const { context } = options.props
  // Base mode (no `mode`): plain-key bindings go quiet while a host dialog pushes
  // its modal mode, so keys typed into a confirm never reach the dashboard, and
  // the layer is live only while the panel holds focus, so none is taken from the prompt.
  context.keymap.layer(() => ({
    enabled: () => options.props.focused,
    commands: [...dashboardRunCommands(options), ...dashboardNavigationCommands(options)],
  }))
}

function dashboardRunCommands(options: DashboardKeyOptions) {
  const { current, currentTask, reload, startOrResume, stop, retryTask } = options
  return [
    {
      id: "makina.dashboard.work",
      title: "Show the tracker's work or the selected row",
      bind: "w",
      enabled: () => options.hasWork(),
      run: () => options.toggleWork(),
    },
    {
      id: "makina.dashboard.refresh",
      title: "Refresh Makina dashboard",
      bind: "r",
      run: () => ignoreRejection(reload()),
    },
    {
      id: "makina.dashboard.run",
      title: "Run or resume selected plan",
      bind: "i",
      enabled: () => current() !== undefined,
      run: () => {
        const plan = current()
        if (plan) {
          ignoreRejection(startOrResume(plan))
        }
      },
    },
    {
      id: "makina.dashboard.stop",
      title: "Stop selected run immediately",
      bind: "s",
      enabled: () => canRequestStop(current()),
      run: () => {
        const plan = current()
        if (plan) {
          ignoreRejection(stop(plan))
        }
      },
    },
    {
      id: "makina.dashboard.retry-task",
      title: "Retry selected failed task",
      bind: "t",
      enabled: () => retryableTask(current(), currentTask()),
      run: () => {
        const plan = current()
        const task = currentTask()
        if (plan && task) {
          ignoreRejection(retryTask(plan, task))
        }
      },
    },
  ]
}

function navigateDashboardRight(options: DashboardKeyOptions): void {
  if (options.focusedPane() === "details") {
    if (!options.showWork() && options.timeline.browsing()) {
      options.timeline.right()
    }
    return
  }
  if (!options.showWork() && options.activeItem()?.kind === "timeline") {
    options.timeline.enter()
  } else if (options.activeItem()?.kind === "file" || options.activeItem()?.kind === "task") {
    options.setFocusedPane("details")
  } else {
    options.expandSelected()
  }
}

function moveDashboardSelection(options: DashboardKeyOptions, delta: number): void {
  if (options.focusedPane() === "details") {
    if (!options.showWork()) {
      options.timeline.move(delta)
    }
  } else {
    options.timeline.clearFile()
    options.setSelected(
      (index) => (index + delta + options.treeItems().length) % options.treeItems().length,
    )
  }
}

/** Tab enters a selected timeline, and otherwise moves focus between the plans and details panes. */
function switchDashboardPane(options: DashboardKeyOptions): void {
  if (
    !options.showWork() &&
    options.focusedPane() === "plans" &&
    options.activeItem()?.kind === "timeline"
  ) {
    options.timeline.enter()
    return
  }
  options.setFocusedPane((value) => {
    if (value === "plans") {
      return "details"
    }
    return "plans"
  })
}

function dashboardNavigationCommands(options: DashboardKeyOptions) {
  const { props, activeItem, treeItems, collapseSelected } = options
  const { focusedPane, setFocusedPane } = options
  return [
    {
      id: "makina.dashboard.pane",
      title: "Switch dashboard pane",
      bind: "tab",
      run: () => switchDashboardPane(options),
    },
    {
      id: "makina.dashboard.plan.previous",
      title: "Previous dashboard row",
      bind: "up",
      enabled: () =>
        treeItems().length > 0 &&
        (focusedPane() === "plans" || (!options.showWork() && options.timeline.browsing())),
      run: () => moveDashboardSelection(options, -1),
    },
    {
      id: "makina.dashboard.plan.next",
      title: "Next dashboard row",
      bind: "down",
      enabled: () =>
        treeItems().length > 0 &&
        (focusedPane() === "plans" || (!options.showWork() && options.timeline.browsing())),
      run: () => moveDashboardSelection(options, 1),
    },
    {
      id: "makina.dashboard.tree.expand.right",
      title: "Expand or open selected dashboard row",
      bind: "right",
      enabled: () => activeItem() !== undefined,
      run: () => navigateDashboardRight(options),
    },
    {
      id: "makina.dashboard.tree.expand.enter",
      title: "Expand or open selected dashboard row",
      bind: "enter",
      enabled: () => activeItem() !== undefined,
      run: () => navigateDashboardRight(options),
    },
    {
      id: "makina.dashboard.tree.collapse",
      title: "Collapse, return, or close dashboard",
      bind: "left",
      run: () => {
        if (focusedPane() === "plans") {
          collapseSelected()
        } else if (!options.showWork() && activeItem()?.kind === "timeline") {
          options.timeline.left()
        } else {
          setFocusedPane("plans")
        }
      },
    },
    {
      id: "makina.dashboard.close.escape",
      title: "Close Makina dashboard",
      bind: "escape",
      run: props.onClose,
    },
    {
      id: "makina.dashboard.close.q",
      title: "Close Makina dashboard",
      bind: "q",
      run: props.onClose,
    },
  ]
}

export { registerDashboardKeys }
