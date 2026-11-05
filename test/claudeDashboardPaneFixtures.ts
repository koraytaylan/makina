import type { DashboardPlan, DashboardTask } from "../src/dashboardTypes.ts"
/** A plan of the dashboard data with no run, overridable per test. */
export function planFixture(overrides: Partial<DashboardPlan> = {}): DashboardPlan {
  return {
    slug: "0001-add-widget",
    title: "Add widget",
    status: "Pending",
    progress: "0/1 tasks",
    outcome: "Pending",
    scope: "",
    tasks: [],
    files: [],
    staged: false,
    execution: "not started",
    ...overrides,
  }
}

/** A numbered plan fixture, so several plans keep distinct slugs. */
export function numberedPlan(index: number, overrides: Partial<DashboardPlan> = {}): DashboardPlan {
  return planFixture({ slug: `000${index}-plan`, title: `Plan ${index}`, ...overrides })
}

/** A task of the dashboard data, to do and with no run facts, overridable per test. */
export function dashboardTask(overrides: Partial<DashboardTask> = {}): DashboardTask {
  return {
    id: "T1",
    title: "Build the widget",
    status: "todo",
    dependsOn: [],
    filePath: "tasks/T1.md",
    ...overrides,
  }
}
