import { isLockfile } from "./gitMerge.ts"
import { gatedTaskMessage } from "./planTask.ts"
import { dependencyAncestors } from "./taskGraph.ts"
import { canonicalTouch, REPOSITORY_ROOT, touchesOverlap } from "./touchClaims.ts"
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

function validateTouchClaims(tasks: Task[], authoring: boolean): string[] {
  const issues: string[] = []
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const ancestors = new Map(tasks.map((task) => [task.id, dependencyAncestors(task, byId)]))
  for (const [index, task] of tasks.entries()) {
    for (const other of tasks.slice(index + 1)) {
      if (
        !(
          task.kind === "chore" ||
          other.kind === "chore" ||
          ancestors.get(task.id)?.has(other.id) ||
          ancestors.get(other.id)?.has(task.id)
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
