import type { DashboardPlan, DashboardTask } from "./dashboard.ts"
import { dashboardTaskStatus, taskCount } from "./dashboardTaskStatus.ts"
import { type TimelineView, truncateLabel } from "./dashboardWaves.ts"

/** Sidebar hierarchy; packet identity is its source file, never its potentially duplicated ID. */
export type TreeItem =
  | { kind: "plan" | "timeline" | "tasks"; planIndex: number }
  | { kind: "file"; planIndex: number; fileIndex: number }
  | { kind: "workstream"; planIndex: number; groupIndex: number; groupKey: string }
  | { kind: "task"; planIndex: number; fileIndex: number; groupKey: string; taskIndex: number }

/** Stable expansion identity, scoped independently of the timeline's collapse state. */
export function treeBranchKey(slug: string, item: TreeItem): string | undefined {
  if (item.kind === "tasks") return JSON.stringify([slug, "tasks"])
  if (item.kind === "workstream") return JSON.stringify([slug, "workstream", item.groupKey])
  return undefined
}

/** Flatten only visible children while keeping task packets out of the document list. */
export function flattenTree(options: {
  plans: DashboardPlan[]
  expanded: string[]
  branches: string[]
  views: TimelineView<DashboardTask>[]
}): TreeItem[] {
  const { plans, expanded, branches, views } = options
  return plans.flatMap((plan, planIndex): TreeItem[] => [
    { kind: "plan", planIndex },
    ...(expanded.includes(plan.slug)
      ? [
          { kind: "timeline" as const, planIndex },
          ...taskTree(plan, planIndex, views[planIndex], branches),
          ...plan.files.flatMap((file, fileIndex): TreeItem[] =>
            file.path.startsWith("tasks/") ? [] : [{ kind: "file", planIndex, fileIndex }],
          ),
        ]
      : []),
  ])
}

function taskTree(
  plan: DashboardPlan,
  planIndex: number,
  view: TimelineView<DashboardTask> | undefined,
  branches: string[],
): TreeItem[] {
  const root: TreeItem = { kind: "tasks", planIndex }
  if (!branches.includes(treeBranchKey(plan.slug, root)!)) return [root]
  const files = new Map(plan.files.map((file, index) => [file.path, index]))
  const tasks = new Map(plan.tasks.map((task, index) => [task, index]))
  return [
    root,
    ...(view?.groups.flatMap((group, groupIndex): TreeItem[] => {
      const header: TreeItem = { kind: "workstream", planIndex, groupIndex, groupKey: group.key }
      if (!branches.includes(treeBranchKey(plan.slug, header)!)) return [header]
      return [
        header,
        ...group.rows.flatMap(({ task }): TreeItem[] => {
          const taskIndex = tasks.get(task)
          const fileIndex = files.get(task.filePath ?? "")
          return taskIndex === undefined || fileIndex === undefined
            ? []
            : [{ kind: "task", planIndex, fileIndex, taskIndex, groupKey: group.key }]
        }),
      ]
    }) ?? []),
  ]
}

/** Return a visible parent, excluding unrelated plans and same-named workstreams. */
export function treeParentIndex(items: TreeItem[], item: TreeItem): number {
  return items.findIndex((row) => {
    if (row.planIndex !== item.planIndex) return false
    if (item.kind === "task") return row.kind === "workstream" && row.groupKey === item.groupKey
    if (item.kind === "workstream") return row.kind === "tasks"
    return row.kind === "plan"
  })
}

/** Present task roots, workstreams, and leaves with explicit monochrome status labels. */
export function taskTreeOption(options: {
  item: TreeItem
  plan: DashboardPlan
  view: TimelineView<DashboardTask> | undefined
  branches: string[]
  limit: number
}): { name: string; description: string } | undefined {
  const { item, plan, view, branches, limit } = options
  const marker = branches.includes(treeBranchKey(plan.slug, item) ?? "") ? "▾" : "▸"
  if (item.kind === "tasks")
    return { name: `  ${marker} Tasks`, description: taskCount(plan.tasks.length) }
  if (item.kind === "workstream") {
    const group = view?.groups[item.groupIndex]
    return {
      name: truncateLabel(`    ${marker} ${group?.label ?? "No workstream"}`, limit),
      description: taskCount(group?.rows.length ?? 0),
    }
  }
  if (item.kind !== "task") return undefined
  const task = plan.tasks[item.taskIndex]!
  return {
    name: truncateLabel(`      ${task.id}: ${task.title}`, limit),
    description: dashboardTaskStatus(task),
  }
}
