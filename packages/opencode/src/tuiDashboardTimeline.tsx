import { planIdentity, type TreeItem } from "@makina/core/dashboardTree.ts"
import type { DashboardPlan, DashboardTask } from "@makina/core/dashboardTypes.ts"
import type { WaveRow } from "@makina/core/dashboardWaveTypes.ts"
import type { DashboardWork } from "@makina/core/dashboardWork.ts"
import type { SyntaxStyle } from "@opentui/core"
import { createMemo } from "solid-js"
import type {
  DashboardSignals,
  MakinaDashboardProps,
  PlanTimeline,
  PlanWaveRow,
  TimelineItem,
} from "./tuiDashboardModel.tsx"

import { fileMarkdown } from "./tuiDashboardModel.tsx"
import type { DashboardSelection } from "./tuiDashboardSelection.tsx"
import type { DashboardTheme } from "./tuiDashboardTheme.tsx"

/** Timeline-pane navigation over the selected plan's timeline. */
type DashboardTimelineNavigation = ReturnType<typeof dashboardTimelineNavigation>

/** Collapse identity of one timeline workstream, scoped to its plan entry's identity. */
function workstreamCollapseKey(owner: string, groupKey: string): string {
  return JSON.stringify([owner, groupKey])
}

/** Predicate telling whether a timeline workstream of the given plan entry is collapsed. */
function workstreamCollapsed(
  collapsedWorkstreams: () => string[],
  owner: () => string,
): (groupKey: string) => boolean {
  return (groupKey) => collapsedWorkstreams().includes(workstreamCollapseKey(owner(), groupKey))
}

/** Position-independent identity of a timeline row: its group plus its packet source. */
function timelineItemKey(item: TimelineItem): string {
  return JSON.stringify([item.groupKey, item.row?.task.filePath ?? null])
}

/** Opens the selected plan's timeline details pane from its first row. */
function enterTimelineDetails(state: DashboardSignals): void {
  state.setTimelineFile(undefined)
  state.setTimelineSelected(0)
  state.setFocusedPane("details")
}

/** The identity of the selected plan, which timeline navigation requires. */
function selectedPlanIdentity(selection: DashboardSelection): string {
  const plan = selection.current()
  if (plan === undefined) {
    throw new Error("Timeline navigation requires a selected plan")
  }
  return planIdentity(plan)
}

function dashboardTimelineNavigation(options: {
  state: DashboardSignals
  selection: DashboardSelection
  views: () => PlanTimeline[]
}) {
  const { state, selection, views } = options
  const view = () => views()[selection.activeItem()?.planIndex ?? -1]
  const owner = () => selectedPlanIdentity(selection)
  const collapsed = workstreamCollapsed(state.collapsedWorkstreams, owner)
  const items = createMemo(() => timelineItems(view(), collapsed))
  const selected = createMemo(() => items()[Math.min(state.timelineSelected(), items().length - 1)])
  const setCollapsed = (key: string, value: boolean) =>
    setWorkstreamCollapsed(state, owner(), key, value)
  const enter = () => enterTimelineDetails(state)
  const right = () => {
    const item = selected()
    if (!item) {
      return
    }
    if (!item.row) {
      return setCollapsed(item.groupKey, false)
    }
    state.setTimelineFile(item.row.task.filePath)
  }
  const left = () => {
    if (state.timelineFile()) {
      return state.setTimelineFile(undefined)
    }
    const item = selected()
    if (item && view()?.grouped && (item.row || !collapsed(item.groupKey))) {
      const parentIndex = items().findIndex((entry) => entry.groupKey === item.groupKey)
      setCollapsed(item.groupKey, true)
      state.setTimelineSelected(parentIndex)
      return
    }
    state.setFocusedPane("plans")
  }
  return {
    enter,
    right,
    left,
    browsing: () =>
      !state.showWork() && selection.activeItem()?.kind === "timeline" && !state.timelineFile(),
    collapsed,
    selected,
    move: (delta: number) => {
      const count = items().length
      if (count) {
        state.setTimelineSelected(
          (Math.min(state.timelineSelected(), count - 1) + delta + count) % count,
        )
      }
    },
    isSelected: (groupKey: string, row?: PlanWaveRow) =>
      state.focusedPane() === "details" &&
      selected()?.groupKey === groupKey &&
      selected()?.row === row,
    fileDetail: () => timelineFileDetail(selection, state.timelineFile()),
    clearFile: () => state.setTimelineFile(undefined),
    /** Reselect a captured timeline row (or its group header) after rows were rebuilt. */
    restore: (previous: TimelineItem | undefined) =>
      restoreTimelineSelection(items(), previous, state.setTimelineSelected),
  }
}

function restoreTimelineSelection(
  items: TimelineItem[],
  previous: TimelineItem | undefined,
  select: (index: number) => unknown,
): void {
  if (!previous) {
    return
  }
  const key = timelineItemKey(previous)
  const index = items.findIndex((item) => timelineItemKey(item) === key)
  const header = items.findIndex((item) => !item.row && item.groupKey === previous.groupKey)
  if (index >= 0) {
    select(index)
  } else if (header >= 0) {
    select(header)
  }
}

function setWorkstreamCollapsed(
  state: DashboardSignals,
  owner: string,
  key: string,
  value: boolean,
): void {
  const identity = workstreamCollapseKey(owner, key)
  state.setCollapsedWorkstreams((keys) => {
    if (value) {
      return [...new Set([...keys, identity])]
    }
    return keys.filter((entry) => entry !== identity)
  })
}

function timelineItems(
  view: PlanTimeline | undefined,
  collapsed: (key: string) => boolean,
): TimelineItem[] {
  return (
    view?.groups.flatMap((group) => {
      let choice: { groupKey: string }[]
      if (view.grouped) {
        choice = [{ groupKey: group.key }]
      } else {
        choice = []
      }
      let choice2: { groupKey: string; row: WaveRow<DashboardTask> }[]
      if (view.grouped && collapsed(group.key)) {
        choice2 = []
      } else {
        choice2 = group.rows.map((row) => ({ groupKey: group.key, row }))
      }
      return [...choice, ...choice2]
    }) ?? []
  )
}

function timelineFileDetail(selection: DashboardSelection, path?: string): string | undefined {
  const file = selection.current()?.files.find((entry) => entry.path === path)
  if (selection.activeItem()?.kind === "timeline" && file) {
    return fileMarkdown(file)
  }
}

/** Reactive accessors and presentation resources shared across dashboard panes. */
interface DashboardLayoutOptions {
  props: MakinaDashboardProps
  theme: () => DashboardTheme
  syntaxStyle: () => SyntaxStyle
  plans: () => DashboardPlan[]
  treeItems: () => TreeItem[]
  expanded: () => string[]
  branches: () => string[]
  timeline: DashboardTimelineNavigation
  views: () => PlanTimeline[]
  activeItem: () => TreeItem | undefined
  selected: () => number
  focusedPane: () => "plans" | "details"
  setSelected: (value: number | ((previous: number) => number)) => unknown
  sidebarLabelLimit: () => number
  detail: () => string
  /** The tracker's work, none when the plans are the source. */
  work: () => DashboardWork | undefined
  /** Whether the detail pane shows the tracker's work in place of the selected row. */
  showWork: () => boolean
  /** The latest reload failure, cleared by the next successful reload. */
  error: () => string
  current: () => DashboardPlan | undefined
}

export type { DashboardLayoutOptions, DashboardTimelineNavigation }
export { dashboardTimelineNavigation }
