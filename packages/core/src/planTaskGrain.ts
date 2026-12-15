import { hostConfigurationTouch } from "./hostConfigurationPaths.ts"
import { orderedSteps, proseText } from "./planArchitecture.ts"
import { isWholeRepositoryClaim } from "./planTaskGraph.ts"
import { isExactFileTouch } from "./touchClaims.ts"
import type { Task } from "./types.ts"

const MAX_TASK_STEPS = 6
/** Most files one task may claim; a larger claim is several tasks. */
const MAX_TASK_TOUCHES = 6
/** Longest task body a junior developer can hold in one pass, in UTF-16 code units. */
const MAX_TASK_BODY_CHARACTERS = 8000
/** Rust package proofs; the structural (load) path keeps exactly this historical rule. */
const CARGO_PACKAGE_PROOF_PATTERN = /cargo (?:test|check) -p/gu
/** Independently runnable package/file proofs across the toolchains plans commonly target. */
const PACKAGE_PROOF_PATTERN =
  /\b(?:cargo (?:test|check) -p|go test \.\/|bun test |pytest |(?:npm|pnpm|yarn)\b[^`\n]*?\s(?:--filter|--workspace|-w)\b)/gu
function validateTaskGrain(tasks: Task[], authoring: boolean): string[] {
  return tasks.flatMap((task) => taskGrainIssues(task, authoring))
}

function taskGrainIssues(task: Task, authoring: boolean): string[] {
  const issues: string[] = []
  const numberedSteps = orderedSteps(proseText(task.body)).count
  if (numberedSteps > MAX_TASK_STEPS) {
    issues.push(
      `task '${task.id}' has ${numberedSteps} numbered steps — more than ${MAX_TASK_STEPS} is too coarse; split it`,
    )
  }
  // No role changes host configuration, so a pending task of either kind that touches it names work
  // nobody can do; a landed task is judged by nothing, and loading an approved plan says nothing.
  if (authoring && task.status !== "done") {
    issues.push(...hostConfigurationTouchIssues([task]))
    // A landed task is never handed to a developer again, so the bounds admission holds pending
    // tasks to say nothing of it: an amended packet that outgrew them after landing stays valid.
    // Chores still run through juniorTaskIssues for its exact-file touch check while skipping size bounds.
    issues.push(...juniorTaskIssues([task]))
  }
  if (task.kind === "chore") {
    return issues
  }
  for (const touch of task.touches) {
    if (touch.includes("/**") || (authoring && isWholeRepositoryClaim(touch))) {
      issues.push(
        `task '${task.id}' claims a '${touch}' glob — a construction task claiming a whole tree has not been cut finely enough`,
      )
    }
  }
  let packageProof: RegExp
  if (authoring) {
    packageProof = PACKAGE_PROOF_PATTERN
  } else {
    packageProof = CARGO_PACKAGE_PROOF_PATTERN
  }
  if ([...task.doneWhen.matchAll(packageProof)].length >= 2) {
    issues.push(
      `task '${task.id}': one Done when naming two independently runnable package proofs — those are two tasks`,
    )
  }
  return issues
}

/**
 * One issue for each touch of a task not yet done that names host configuration (`hostConfigurationPaths.ts`):
 * no factory role changes it, so the work is a person's.
 */
function hostConfigurationTouchIssues(tasks: readonly Task[]): string[] {
  return tasks
    .filter((task) => task.status !== "done")
    .flatMap((task) =>
      task.touches.flatMap((touch) => {
        const name = hostConfigurationTouch(touch)
        if (name === undefined) {
          return []
        }
        return [
          `task '${task.id}' touch '${touch}' is host configuration (${name}): OpenCode or Claude Code loads settings, programs or code from it, so no factory role changes it; a person makes that change`,
        ]
      }),
    )
}

/**
 * The junior-task bounds that let a developer stay inside one task: a bounded body, a few touches,
 * and each touch naming one exact file (never a glob or a directory). Applied when authoring a
 * plan and again before implementation admission, so tasks that exceed them are split or repaired
 * before any run. A chore is held to the exact-file rule alone: its size is the host's to bound
 * (a task read from a tracker item is one, and quotes the item's own text), never a developer's.
 */
function juniorTaskIssues(tasks: readonly Task[]): string[] {
  return tasks.flatMap((task) => {
    const issues: string[] = []
    if (task.kind !== "chore" && task.touches.length > MAX_TASK_TOUCHES) {
      issues.push(
        `task '${task.id}' claims ${task.touches.length} touches — more than ${MAX_TASK_TOUCHES} is too broad for one developer; split it`,
      )
    }
    for (const touch of task.touches) {
      if (!isExactFileTouch(touch)) {
        issues.push(
          `task '${task.id}' touch '${touch}' is not one exact file; name each file the task edits`,
        )
      }
    }
    if (task.kind !== "chore" && task.body.length > MAX_TASK_BODY_CHARACTERS) {
      issues.push(
        `task '${task.id}' body is ${task.body.length} characters — more than ${MAX_TASK_BODY_CHARACTERS} is too much for one developer; split it`,
      )
    }
    return issues
  })
}

export {
  hostConfigurationTouchIssues,
  juniorTaskIssues,
  MAX_TASK_BODY_CHARACTERS,
  MAX_TASK_TOUCHES,
  validateTaskGrain,
}
