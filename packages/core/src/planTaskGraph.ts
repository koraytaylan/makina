import { isLockfile } from "./gitMerge.ts"
import { gatedTaskMessage } from "./planTask.ts"
import { dependencyAncestors } from "./taskGraph.ts"
import {
  canonicalTouch,
  GLOB_CHARACTER_PATTERN,
  pathAndAncestors,
  REPOSITORY_ROOT,
  touchesOverlap,
} from "./touchClaims.ts"
import type { Task } from "./types.ts"

function validateTaskGraph(tasks: Task[], authoring: boolean): string[] {
  const issues: string[] = []
  if (authoring) {
    issues.push(...tasks.filter((task) => task.gated).map(gatedTaskMessage))
  }
  const byId = new Map(tasks.map((task) => [task.id, task]))
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!byId.has(dependency)) {
        issues.push(`task '${task.id}' depends on unknown task '${dependency}'`)
      } else if (
        !task.gated &&
        byId.get(dependency)?.gated &&
        byId.get(dependency)?.status !== "done"
      ) {
        issues.push(`task '${task.id}' depends on unfinished gated task '${dependency}'`)
      }
    }
  }
  issues.push(...dependencyCycleIssues(tasks, byId))
  if (tasks.length > 0 && tasks.every((task) => task.gated)) {
    issues.push(
      "every task is gated — the factory would report Completed without dispatching anything",
    )
  }
  return issues
}

/**
 * Report each dependency cycle once, naming only its members, using a
 * three-color depth-first search over one shared path stack.
 */
function dependencyCycleIssues(tasks: Task[], byId: Map<string, Task>): string[] {
  const issues: string[] = []
  const finished = new Set<string>()
  const path: string[] = []
  const onPath = new Set<string>()
  const visit = (id: string): void => {
    if (finished.has(id)) {
      return
    }
    if (onPath.has(id)) {
      issues.push(`dependency cycle: ${[...path.slice(path.indexOf(id)), id].join(" -> ")}`)
      return
    }
    const task = byId.get(id)
    if (!task) {
      return
    }
    onPath.add(id)
    path.push(id)
    for (const dependency of task.dependsOn) {
      visit(dependency)
    }
    path.pop()
    onPath.delete(id)
    finished.add(id)
  }
  for (const task of tasks) {
    visit(task.id)
  }
  return issues
}

/** Whether a canonical claim covers the whole repository or an unanchored tree. */
function isWholeRepositoryClaim(touch: string): boolean {
  const canonical = canonicalTouch(touch)
  return (
    canonical === REPOSITORY_ROOT ||
    canonical === "*" ||
    canonical === "**" ||
    canonical.startsWith("**/")
  )
}

/** The first conflicting claim pair, compared exactly (structural) or canonically (authoring). */
function sharedClaim(
  task: Task,
  other: Task,
  authoring: boolean,
): { left: string; right: string } | undefined {
  for (const left of task.touches) {
    for (const right of other.touches) {
      if (!(isLockfile(left) || isLockfile(right))) {
        let conflict: boolean
        if (authoring) {
          conflict = touchesOverlap(canonicalTouch(left), canonicalTouch(right))
        } else {
          conflict = left === right
        }
        if (conflict) {
          return { left, right }
        }
      }
    }
  }
  return undefined
}

/** The refusal for two tasks that claim overlapping mutation paths, or undefined when they share none. */
function sharedClaimIssue(task: Task, other: Task, authoring: boolean): string | undefined {
  const shared = sharedClaim(task, other, authoring)
  if (shared === undefined) {
    return undefined
  }
  let claim: string
  if (canonicalTouch(shared.left) === canonicalTouch(shared.right)) {
    claim = `both claim '${shared.left}'`
  } else {
    claim = `claim overlapping paths '${shared.left}' and '${shared.right}'`
  }
  return `tasks '${task.id}' and '${other.id}' ${claim} — two intern tasks may not list the same non-lockfile mutation path; sequence them with depends_on or split`
}

/**
 * Index literal claims in both directions so a directory may appear before or
 * after its children. Patterns and the repository root can reach any task.
 * The original packet order still decides the diagnostic for each pair.
 */
function claimCandidates(tasks: Task[], authoring: boolean) {
  const exact = new Map<string, number[]>()
  const descendants = new Map<string, number[]>()
  const broad = new Set<number>()
  const claims = tasks.map((task) => {
    if (task.kind === "chore") {
      return []
    }
    const paths = task.touches.filter((path) => !isLockfile(path))
    if (authoring) {
      return paths.map(canonicalTouch)
    }
    return paths
  })
  for (const [index, paths] of claims.entries()) {
    for (const path of paths) {
      exact.getOrInsertComputed(path, () => []).push(index)
      if (authoring && (path === REPOSITORY_ROOT || GLOB_CHARACTER_PATTERN.test(path))) {
        broad.add(index)
      }
    }
  }
  const parents = claims.map((paths, index) => {
    if (!authoring) {
      return []
    }
    const directories = paths
      .flatMap((path) => pathAndAncestors(path).slice(0, -1))
      .filter((path) => exact.has(path))
    for (const directory of directories) {
      descendants.getOrInsertComputed(directory, () => []).push(index)
    }
    return directories
  })
  return (index: number): number[] => {
    if (claims[index].length === 0) {
      return []
    }
    if (broad.has(index)) {
      return Array.from(claims.keys()).slice(index + 1)
    }
    const owners = [...claims[index], ...parents[index]].flatMap((path) => exact.get(path) ?? [])
    const children = claims[index].flatMap((path) => descendants.get(path) ?? [])
    const candidates = new Set([...broad, ...owners, ...children])
    return [...candidates].filter((owner) => owner > index).sort((a, b) => a - b)
  }
}

function validateTouchClaims(tasks: Task[], authoring: boolean): string[] {
  const issues: string[] = []
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const ancestors = new Map<string, Set<string>>()
  const dependencies = (task: Task) =>
    ancestors.getOrInsertComputed(task.id, () =>
      dependencyAncestors(byId.get(task.id) ?? task, byId),
    )
  const candidates = claimCandidates(tasks, authoring)
  for (const [index, task] of tasks.entries()) {
    for (const next of candidates(index)) {
      const other = tasks[next]
      if (
        !(
          other.kind === "chore" ||
          dependencies(task).has(other.id) ||
          dependencies(other).has(task.id)
        )
      ) {
        const issue = sharedClaimIssue(task, other, authoring)
        if (issue !== undefined) {
          issues.push(issue)
        }
      }
    }
  }
  return issues
}

export { isWholeRepositoryClaim, validateTaskGraph, validateTouchClaims }
