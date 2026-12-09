/** The cumulative retry budget of a failed task: its retries across every repair, what each answered and what restarts it. */

import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { failureFingerprint } from "./gateFingerprint.ts"
import { branchExists } from "./gitRepository.ts"
import { landedDependenciesMissing } from "./taskDependencies.ts"
import type { Task } from "./types.ts"

/** Retries a task may be granted across every repair and retry of the run, in total. */
const MAX_TASK_RETRIES = 5

/** How many granted retries may answer the same failure before it is refused rather than retried. */
const MAX_RETRIES_PER_FAILURE = 2

/**
 * What identifies the failure a retry answers: the work and contract the task failed on, so the
 * roles' wording of an unchanged failure cannot make it look new, or the failure's text for a task
 * that failed before that identity was recorded.
 */
function retriedFailure(tstate: TaskCheckpoint, failureReason: string): string {
  return tstate.failedWork ?? failureFingerprint(failureReason)
}

/**
 * The refusal that stops a failed task's retry, or undefined when the retry may run. A retry is
 * refused when the task has used its cumulative budget, or when the failure it would answer has
 * already been retried the per-failure limit: retrying the same failure without a change to its
 * cause only repeats it.
 */
function retryRefusal(tstate: TaskCheckpoint | undefined): string | undefined {
  if (tstate?.failureReason === undefined) {
    return undefined
  }
  const history = tstate.retryFailures ?? []
  if (history.length >= MAX_TASK_RETRIES) {
    return `refused: the task has already used its ${MAX_TASK_RETRIES} retries across every repair; a further retry cannot change its outcome`
  }
  const fingerprint = retriedFailure(tstate, tstate.failureReason)
  const repeats = history.filter((recorded) => recorded === fingerprint).length
  if (repeats >= MAX_RETRIES_PER_FAILURE) {
    return `refused: the same failure has already been retried ${repeats} times without a change to its cause; the task needs a changed plan, a changed input or a person's decision`
  }
  return undefined
}

/** The failure a retry of the task answers, as its history records it; undefined when the task carries none. */
function failureToRetry(tstate: TaskCheckpoint): string | undefined {
  if (tstate.failureReason === undefined) {
    return undefined
  }
  return retriedFailure(tstate, tstate.failureReason)
}

/**
 * Record a granted retry of `failure`: by default the failure the task carries now, else the one
 * it carried when the retry was granted, which the task's setup may have cleared since.
 */
function recordRetry(tstate: TaskCheckpoint, failure = failureToRetry(tstate)): void {
  if (failure === undefined) {
    return
  }
  tstate.retryFailures = [...(tstate.retryFailures ?? []), failure]
}

/**
 * Restart the retry history of a failed task whose saved branch lacks a dependency that has since
 * landed: its retry runs on work no earlier failure judged, so it repeats none of them. A task with
 * no saved branch keeps its history.
 * @returns The landed dependencies the retry gains; empty when the history stands.
 */
async function restartRetriesOnLandedDependencies(
  root: string,
  task: Pick<Task, "dependsOn">,
  checkpoint: Pick<Checkpoint, "tasks">,
  tstate: TaskCheckpoint,
): Promise<string[]> {
  if ((tstate.retryFailures?.length ?? 0) === 0 || !(await branchExists(root, tstate.branch))) {
    return []
  }
  const gained = await landedDependenciesMissing(root, task, checkpoint, tstate.branch)
  if (gained.length > 0) {
    tstate.retryFailures = []
  }
  return gained
}

export {
  failureToRetry,
  MAX_RETRIES_PER_FAILURE,
  MAX_TASK_RETRIES,
  recordRetry,
  restartRetriesOnLandedDependencies,
  retryRefusal,
}
