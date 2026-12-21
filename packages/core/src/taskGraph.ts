/**
 * Dependency reachability over a plan's task graph, shared by structural plan
 * validation and execution-contract checks, which must agree on it.
 */
import type { Task, TaskStatus } from "./types.ts"

/**
 * Every task id `task` transitively depends on, walked iteratively through
 * `byId`, so a dependency cycle terminates and an unknown dependency id (in a
 * structurally unvalidated plan) is recorded without being followed instead of
 * crashing. `task` itself is included only when it lies on a dependency cycle.
 */
export function dependencyAncestors(
  task: Pick<Task, "dependsOn">,
  byId: ReadonlyMap<string, Pick<Task, "dependsOn">>,
): Set<string> {
  const ancestors = new Set<string>()
  const pending = [...task.dependsOn]
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (!ancestors.has(id)) {
      ancestors.add(id)
      pending.push(...(byId.get(id)?.dependsOn ?? []))
    }
  }
  return ancestors
}

/** Whether every prerequisite of a task has landed. */
export function dependenciesDone(
  task: Pick<Task, "dependsOn">,
  statuses: ReadonlyMap<string, TaskStatus | "unknown">,
): boolean {
  return task.dependsOn.every((dependency) => statuses.get(dependency) === "done")
}
