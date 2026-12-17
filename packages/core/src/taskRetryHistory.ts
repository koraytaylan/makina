/** The cumulative retry budget of a failed task: its retries across every repair, what each answered and what restarts it. */

import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { REPAIR_COMMAND_NAME } from "./commandText.ts"
import type { DashboardPlan, DashboardTask } from "./dashboardTypes.ts"
import { refusalOf } from "./errorMessage.ts"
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
    return refusalOf(`the task has already used its ${MAX_TASK_RETRIES} retries across repairs`)
  }
  const fingerprint = retriedFailure(tstate, tstate.failureReason)
  const repeats = history.filter((recorded) => recorded === fingerprint).length
  if (repeats >= MAX_RETRIES_PER_FAILURE) {
    return refusalOf(
      `the same failure has already been retried ${repeats} times without a change to its cause`,
    )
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

/** The budget decision available without reading Git ancestry. */
function retryBudget(
  checkpoint: Pick<Checkpoint, "tasks" | "planApproved"> | undefined,
  task: Pick<Task, "id" | "dependsOn">,
): { kind: "available" } | { kind: "exhausted" | "check-dependencies"; refusal: string } {
  const refusal = retryRefusal(checkpoint?.tasks[task.id])
  if (refusal === undefined) {
    return { kind: "available" }
  }
  if (
    mayGainLandedDependency(checkpoint, task) ||
    (checkpoint?.planApproved !== undefined &&
      checkpoint.tasks[task.id]?.branch &&
      Object.values(checkpoint.tasks).some(({ landingOid }) => landingOid !== undefined))
  ) {
    return { kind: "check-dependencies", refusal }
  }
  return { kind: "exhausted", refusal }
}

function mayGainLandedDependency(
  checkpoint: Pick<Checkpoint, "tasks"> | undefined,
  task: Pick<Task, "id" | "dependsOn">,
): boolean {
  return Boolean(
    checkpoint?.tasks[task.id]?.branch &&
      task.dependsOn.some((id) => checkpoint.tasks[id]?.landingOid !== undefined),
  )
}

/** Whether to offer a retry in a shared dashboard snapshot, with uncertain ancestry checked on request. */
function canOfferTaskRetry(plan: DashboardPlan, task: DashboardTask): boolean {
  return (
    task.status === "failed" &&
    !task.gated &&
    plan.checkpointError === undefined &&
    plan.readError === undefined &&
    retryBudget(plan.checkpoint, task).kind !== "exhausted"
  )
}

/** A retry may exceed its recorded budget only if its saved branch would gain landed work. */
async function resolveTaskRetryBudget(
  root: string,
  checkpoint: Pick<Checkpoint, "tasks">,
  task: Pick<Task, "id" | "dependsOn">,
): Promise<{ refusal?: string; gained: string[] }> {
  const state = checkpoint.tasks[task.id]
  if (
    (state?.retryFailures?.length ?? 0) > 0 &&
    mayGainLandedDependency(checkpoint, task) &&
    (await branchExists(root, state.branch))
  ) {
    const gained = await landedDependenciesMissing(root, task, checkpoint, state.branch)
    if (gained.length > 0) {
      return { gained }
    }
  }
  return { refusal: retryRefusal(state), gained: [] }
}

function retryRepairStep(slug: string): string {
  return `Run /${REPAIR_COMMAND_NAME} ${slug} and describe what needs to change.`
}

export {
  canOfferTaskRetry,
  failureToRetry,
  MAX_RETRIES_PER_FAILURE,
  MAX_TASK_RETRIES,
  recordRetry,
  resolveTaskRetryBudget,
  retryBudget,
  retryRefusal,
  retryRepairStep,
}
