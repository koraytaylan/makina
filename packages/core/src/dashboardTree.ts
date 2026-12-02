import { dashboardTaskStatus, taskCountWithGated, taskTitleLabel } from "./dashboardTaskStatus.ts"
import { isTaskPacketPath } from "./dashboardTasks.ts"
import type { DashboardPlan, DashboardTask } from "./dashboardTypes.ts"
import { truncateLabel } from "./dashboardWaveLabels.ts"
import { TIMELINE_UNGROUPED_LABEL } from "./dashboardWaves.ts"
import type { TimelineView } from "./dashboardWaveTypes.ts"

const TREE_MARKER_EXPANDED = "▾"
const TREE_MARKER_COLLAPSED = "▸"

/** Disclosure marker shared by every expandable sidebar row and timeline group header. */
function treeMarker(expanded: boolean): string {
  if (expanded) {
    return TREE_MARKER_EXPANDED
  }
  return TREE_MARKER_COLLAPSED
}

/** Sidebar hierarchy; packet identity is its source file, never its potentially duplicated ID. */
type TreeItem =
  | { kind: "plan" | "timeline" | "tasks"; planIndex: number }
  | { kind: "file"; planIndex: number; fileIndex: number }
  | { kind: "workstream"; planIndex: number; groupIndex: number; groupKey: string }
  | { kind: "task"; planIndex: number; fileIndex: number; groupKey: string; taskIndex: number }

/**
 * Stable expansion identity of a task branch, scoped to its owning plan entry's
 * {@link planIdentity} (never the bare slug, which a published plan and a staged
 * copy can share) and independent of the timeline's collapse state.
 */
function treeBranchKey(owner: string, item: TreeItem): string | undefined {
  if (item.kind === "tasks") {
    return JSON.stringify([owner, "tasks"])
  }
  if (item.kind === "workstream") {
    return JSON.stringify([owner, "workstream", item.groupKey])
  }
  return undefined
}

/**
 * Position-independent identity of a plan entry: published, staged and pending
 * batch copies of one slug stay distinct.
 */
function planIdentity(plan: DashboardPlan): string {
  return JSON.stringify([plan.slug, plan.staged, plan.planningBranch ?? null])
}

/**
 * Position-independent identity of a sidebar row, so a selection survives
 * reloads that insert, remove or reorder rows. Files and task packets are keyed
 * by their source path, workstreams by their group key.
 */
function treeItemKey(plans: DashboardPlan[], item: TreeItem): string | undefined {
  const plan = plans[item.planIndex]
  if (!plan) {
    return undefined
  }
  const owner = planIdentity(plan)
  if (item.kind === "file" || item.kind === "task") {
    return JSON.stringify([owner, item.kind, plan.files[item.fileIndex]?.path ?? null])
  }
  if (item.kind === "workstream") {
    return JSON.stringify([owner, item.kind, item.groupKey])
  }
  return JSON.stringify([owner, item.kind])
}

/** A selected row's identity captured before a reload. */
interface TreeSelectionKey {
  item: string
  plan: string
}

/** Capture the identity of the row at `index`, or undefined when nothing is selected. */
function treeSelectionKey(
  plans: DashboardPlan[],
  items: TreeItem[],
  index: number,
): TreeSelectionKey | undefined {
  const item = items[index]
  const plan = item && plans[item.planIndex]
  const key = item && treeItemKey(plans, item)
  if (plan && key) {
    return { item: key, plan: planIdentity(plan) }
  }
  return undefined
}

/**
 * Locate a previously selected row in a reloaded tree: the same row when it is
 * still visible (`exact`), otherwise its plan's row; undefined when the plan
 * itself is gone, so the caller can never land on a different plan by position.
 */
function relocateTreeSelection(
  plans: DashboardPlan[],
  items: TreeItem[],
  key: TreeSelectionKey,
): { index: number; exact: boolean } | undefined {
  const index = items.findIndex((item) => treeItemKey(plans, item) === key.item)
  if (index >= 0) {
    return { index, exact: true }
  }
  const planRow = items.findIndex((item) => {
    const plan = plans[item.planIndex]
    return item.kind === "plan" && plan !== undefined && planIdentity(plan) === key.plan
  })
  if (planRow >= 0) {
    return { index: planRow, exact: false }
  }
  return undefined
}

/**
 * Flatten only visible children while keeping task packets out of the document
 * list; `expanded` holds the {@link planIdentity} of each expanded plan entry.
 */
function flattenTree(options: {
  plans: DashboardPlan[]
  expanded: string[]
  branches: string[]
  views: TimelineView<DashboardTask>[]
}): TreeItem[] {
  const { plans, expanded, branches, views } = options
  return plans.flatMap((plan, planIndex): TreeItem[] => {
    let choice: TreeItem[]
    if (expanded.includes(planIdentity(plan))) {
      choice = [
        { kind: "timeline" as const, planIndex },
        ...taskTree(plan, planIndex, views[planIndex], branches),
        ...plan.files.flatMap((file, fileIndex): TreeItem[] => {
          if (isTaskPacketPath(file.path)) {
            return []
          }
          return [{ kind: "file", planIndex, fileIndex }]
        }),
      ]
    } else {
      choice = []
    }
    return [{ kind: "plan", planIndex }, ...choice]
  })
}

function taskTree(
  plan: DashboardPlan,
  planIndex: number,
  view: TimelineView<DashboardTask> | undefined,
  branches: string[],
): TreeItem[] {
  const owner = planIdentity(plan)
  const root: TreeItem = { kind: "tasks", planIndex }
  const rootKey = treeBranchKey(owner, root)
  if (rootKey === undefined) {
    throw new Error("tasks tree item has no branch key")
  }
  if (!branches.includes(rootKey)) {
    return [root]
  }
  const files = new Map(plan.files.map((file, index) => [file.path, index]))
  const tasks = new Map(plan.tasks.map((task, index) => [task, index]))
  return [
    root,
    ...(view?.groups.flatMap((group, groupIndex): TreeItem[] => {
      const header: TreeItem = { kind: "workstream", planIndex, groupIndex, groupKey: group.key }
      const headerKey = treeBranchKey(owner, header)
      if (headerKey === undefined) {
        throw new Error("workstream tree item has no branch key")
      }
      if (!branches.includes(headerKey)) {
        return [header]
      }
      return [
        header,
        ...group.rows.flatMap(({ task }): TreeItem[] => {
          const taskIndex = tasks.get(task)
          const fileIndex = files.get(task.filePath)
          if (taskIndex === undefined || fileIndex === undefined) {
            return []
          }
          return [{ kind: "task", planIndex, fileIndex, taskIndex, groupKey: group.key }]
        }),
      ]
    }) ?? []),
  ]
}

/** Return a visible parent, excluding unrelated plans and same-named workstreams. */
function treeParentIndex(items: TreeItem[], item: TreeItem): number {
  return items.findIndex((row) => {
    if (row.planIndex !== item.planIndex) {
      return false
    }
    if (item.kind === "task") {
      return row.kind === "workstream" && row.groupKey === item.groupKey
    }
    if (item.kind === "workstream") {
      return row.kind === "tasks"
    }
    return row.kind === "plan"
  })
}

/** Indentation below a plan entry: sections (tasks, timeline, files), then workstreams, then tasks. */
const SECTION_INDENT = "  "
const WORKSTREAM_INDENT = `${SECTION_INDENT}${SECTION_INDENT}`
const TASK_INDENT = `${WORKSTREAM_INDENT}${SECTION_INDENT}`

/**
 * Present every row below a plan entry, with explicit monochrome status labels
 * for task roots, workstreams and leaves; undefined only for the plan row itself.
 */
function planChildTreeOption(options: {
  item: TreeItem
  plan: DashboardPlan
  view: TimelineView<DashboardTask> | undefined
  branches: string[]
  limit: number
}): { name: string; description: string } | undefined {
  const { item, plan, view, branches, limit } = options
  if (item.kind === "timeline") {
    return {
      name: truncateLabel(`${SECTION_INDENT}Timeline`, limit),
      description: taskCountWithGated(plan.tasks),
    }
  }
  if (item.kind === "file") {
    return {
      name: truncateLabel(
        `${SECTION_INDENT}${plan.files[item.fileIndex]?.path ?? "unknown file"}`,
        limit,
      ),
      description: "Plan document",
    }
  }
  const marker = treeMarker(branches.includes(treeBranchKey(planIdentity(plan), item) ?? ""))
  if (item.kind === "tasks") {
    return { name: `${SECTION_INDENT}${marker} Tasks`, description: taskCountWithGated(plan.tasks) }
  }
  if (item.kind === "workstream") {
    const group = view?.groups[item.groupIndex]
    return {
      name: truncateLabel(
        `${WORKSTREAM_INDENT}${marker} ${group?.label ?? TIMELINE_UNGROUPED_LABEL}`,
        limit,
      ),
      description: taskCountWithGated(group?.rows.map((row) => row.task) ?? []),
    }
  }
  if (item.kind !== "task") {
    return undefined
  }
  const task = plan.tasks[item.taskIndex]
  if (task === undefined) {
    throw new Error(`task index ${item.taskIndex} is outside plan ${plan.slug}`)
  }
  return {
    name: truncateLabel(`${TASK_INDENT}${taskTitleLabel(task)}`, limit),
    description: dashboardTaskStatus(task),
  }
}

export type { TreeItem, TreeSelectionKey }
export {
  flattenTree,
  planChildTreeOption,
  planIdentity,
  relocateTreeSelection,
  treeBranchKey,
  treeItemKey,
  treeMarker,
  treeParentIndex,
  treeSelectionKey,
}
