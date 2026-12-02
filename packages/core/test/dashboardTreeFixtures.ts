import { flattenTree, planIdentity, type TreeItem, treeBranchKey } from "../src/dashboardTree.ts"
import type { DashboardPlan, DashboardTask } from "../src/dashboardTypes.ts"
import { timelineView } from "../src/dashboardWaves.ts"

export const WIDTH = 80
/** Chart-mode fallback line of a gated packet: its title and status both say gated. */
export const GATED_ROW_LINE = /^W1 · gate: Gate \(gated\) *\[⊘ gated\]$/u

export function plan(slug: string, tasks: DashboardTask[]): DashboardPlan {
  return {
    slug,
    tasks,
    title: slug,
    status: "planned",
    progress: "ready",
    outcome: "—",
    scope: "Scope",
    staged: false,
    execution: "not started",
    files: [
      { path: "PLAN.md", content: "Scope" },
      ...tasks.map((entry) => ({ path: entry.filePath, content: entry.title })),
    ],
  }
}

export function task(title: string, workstream?: string): DashboardTask {
  return {
    id: "duplicate",
    title,
    filePath: `tasks/${title}.md`,
    status: "todo",
    dependsOn: [],
    workstream,
  }
}

export function tree(plans: DashboardPlan[], branches: string[] = []) {
  return flattenTree({
    plans,
    branches,
    expanded: plans.map(planIdentity),
    views: plans.map((entry) => timelineView(entry.tasks, WIDTH)),
  })
}

export function expand(owner: DashboardPlan, item: TreeItem): string {
  const key = treeBranchKey(planIdentity(owner), item)
  if (!key) {
    throw new Error("Expected an expandable task branch")
  }
  return key
}
