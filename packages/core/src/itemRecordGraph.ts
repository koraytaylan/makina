/**
 * The dependencies of an item's tasks: what the tracker and the readers say each waits for, then the
 * order the host adds so that two tasks never change one file at once. Pure.
 */
import { isLockfile } from "./gitMerge.ts"
import { dependencyAncestors } from "./taskGraph.ts"
import { canonicalTouch } from "./touchClaims.ts"

/** One task as its dependencies are decided: what the tracker and its reader named, and the files it changes. */
interface GraphTask {
  readonly key: string
  /** The keys the tracker says it waits for. */
  readonly blockedBy: readonly string[]
  /** The keys its reader found it needs. */
  readonly dependsOn: readonly string[]
  readonly touches: readonly string[]
}

class TrackerCycleError extends Error {}

/** Throws when `tasks` contain a dependency cycle among the tracker's `blockedBy` edges. */
function assertTrackerDependenciesAcyclic(
  tasks: readonly Pick<GraphTask, "key" | "blockedBy">[],
): Map<string, { dependsOn: string[] }> {
  const order = new Map(tasks.map((task, index) => [task.key, index]))
  const byKey = new Map(
    tasks.map((task) => [task.key, { dependsOn: namedKeys(task.blockedBy, task, order) }]),
  )
  topologicalOrder(tasks, byKey)
  return byKey
}

/**
 * The final `dependsOn` of every task, in the order of `tasks`, each listing its dependencies in that
 * order. A key that is not another task's is dropped, so a closed or unknown sub-item and a task's own
 * key wait for nothing. The tracker's edges are the person's: a cycle among them alone is refused. A
 * reader's edge is added, in the item's order, only when it closes no cycle, and is dropped when it
 * would. Tasks that change one non-lockfile file and are not already ordered through any chain are
 * then ordered, the later of a stable topological order depending on the earlier.
 * @throws {Error} Naming the keys of a cycle among the tracker's own edges.
 */
function taskDependencies(tasks: readonly GraphTask[]): string[][] {
  const order = new Map(tasks.map((task, index) => [task.key, index]))
  const byKey = readerDependencies(tasks, order)
  const topological = topologicalOrder(tasks, byKey)
  const lastOwner = new Map<string, number>()
  for (const [position, task] of topological.entries()) {
    const own = byKey.get(task.key)
    // Each file's owners already form a chain. Only its nearest owner can add an edge.
    const previous = new Set<number>()
    for (const file of new Set(
      task.touches.filter((path) => !isLockfile(path)).map(canonicalTouch),
    )) {
      const owner = lastOwner.get(file)
      if (owner !== undefined) {
        previous.add(owner)
      }
      lastOwner.set(file, position)
    }
    for (const index of [...previous].sort((a, b) => b - a)) {
      const earlier = topological[index]
      if (own && !dependencyAncestors(own, byKey).has(earlier.key)) {
        own.dependsOn = sortedByItem([...own.dependsOn, earlier.key], order)
      }
    }
  }
  return tasks.map((task) => byKey.get(task.key)?.dependsOn ?? [])
}

/** Adding prerequisites never changes who waits on this task. Walk the reverse graph once per reader. */
function readerDependencies(tasks: readonly GraphTask[], order: ReadonlyMap<string, number>) {
  const byKey = assertTrackerDependenciesAcyclic(tasks)
  const reverse = new Map<string, { dependsOn: string[] }>()
  const addDependent = (key: string, dependent: string) => {
    reverse.getOrInsertComputed(key, () => ({ dependsOn: [] })).dependsOn.push(dependent)
  }
  for (const [key, task] of byKey) {
    for (const dependency of task.dependsOn) {
      addDependent(dependency, key)
    }
  }
  for (const task of tasks) {
    const own = byKey.get(task.key)
    if (own) {
      const dependents = dependencyAncestors({ dependsOn: [task.key] }, reverse)
      const dependencies = new Set(own.dependsOn)
      for (const key of task.dependsOn) {
        if (order.has(key) && !(dependents.has(key) || dependencies.has(key))) {
          dependencies.add(key)
          addDependent(key, task.key)
        }
      }
      own.dependsOn = sortedByItem([...dependencies], order)
    }
  }
  return byKey
}

/** The keys of `keys` that are other tasks of the item, once each, in the item's order. */
function namedKeys(
  keys: readonly string[],
  task: Pick<GraphTask, "key">,
  order: ReadonlyMap<string, number>,
): string[] {
  return sortedByItem(
    [...new Set(keys)].filter((key) => key !== task.key && order.has(key)),
    order,
  )
}

function sortedByItem(keys: readonly string[], order: ReadonlyMap<string, number>): string[] {
  return [...keys].sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0))
}

/**
 * The tasks with each after every task it waits for, ties in the item's own order.
 * @throws {Error} Naming the keys of a dependency cycle.
 */
function topologicalOrder<T extends Pick<GraphTask, "key">>(
  tasks: readonly T[],
  byKey: ReadonlyMap<string, { dependsOn: string[] }>,
): T[] {
  const placed = new Set<string>()
  const ordered: T[] = []
  while (ordered.length < tasks.length) {
    const next = tasks.find(
      (task) =>
        !placed.has(task.key) &&
        (byKey.get(task.key)?.dependsOn ?? []).every((key) => placed.has(key)),
    )
    if (next === undefined) {
      throw new TrackerCycleError(
        `sub-items wait for each other in a cycle: ${cycleOf(tasks, byKey, placed)}`,
      )
    }
    placed.add(next.key)
    ordered.push(next)
  }
  return ordered
}

/** The keys of one dependency cycle among the tasks not yet placed, as `a -> b -> a`. */
function cycleOf(
  tasks: readonly Pick<GraphTask, "key">[],
  byKey: ReadonlyMap<string, { dependsOn: string[] }>,
  placed: ReadonlySet<string>,
): string {
  // Every task left waits for another one left, so following the first of them reaches a repeat.
  const path: string[] = []
  let key = tasks.find((task) => !placed.has(task.key))?.key
  while (key !== undefined && !path.includes(key)) {
    path.push(key)
    key = (byKey.get(key)?.dependsOn ?? []).find((dependency) => !placed.has(dependency))
  }
  if (key === undefined) {
    return path.join(" -> ")
  }
  return [...path.slice(path.indexOf(key)), key].join(" -> ")
}

export type { GraphTask }
export { assertTrackerDependenciesAcyclic, TrackerCycleError, taskDependencies }
