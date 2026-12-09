/**
 * A person's request to retry one failed task, which both hosts answer in the same words: a live
 * run takes the task back into its task pool at once (liveTaskRetry.ts); with no run live and the
 * task failed in its saved run, the caller resumes the run, which retries every failed task.
 */
import { runIsStoppable } from "./checkpointLock.ts"
import { loadDashboardPlans } from "./dashboard.ts"
import { refusalReason } from "./errorMessage.ts"
import { retryLiveTask } from "./liveTaskRetry.ts"

/**
 * What a retry request came to. `retried`: the live run took the task back. `refused`: nothing was
 * retried, and `text` says why. `resume`: no run is live and the saved run records the task failed, so
 * the caller resumes the run, and `text` is what it tells the person.
 */
type TaskRetryRequest =
  | { readonly kind: "retried"; readonly text: string }
  | { readonly kind: "refused"; readonly text: string }
  | { readonly kind: "resume"; readonly text: string }

/** Whether the plan's saved run records the task as failed, which a resume retries. */
async function savedTaskFailed(root: string, slug: string, taskId: string): Promise<boolean> {
  const plan = (await loadDashboardPlans(root)).find((candidate) => candidate.slug === slug)
  return plan?.tasks.some((task) => task.id === taskId && task.status === "failed") === true
}

/**
 * Asks for one failed task of the plan `slug` to retry with a fresh budget. A task the run does not
 * know, one that has not failed, one its live run refuses to take back, and a run that is live but
 * can no longer take a task back are refused, and nothing is changed.
 */
async function requestTaskRetry(
  root: string,
  slug: string,
  taskId: string,
): Promise<TaskRetryRequest> {
  const outcome = await retryLiveTask(root, slug, taskId)
  if (outcome === "retried") {
    return {
      kind: "retried",
      text: `Retrying ${taskId} of ${slug} in its live run with a fresh budget.`,
    }
  }
  if (outcome === "unknown-task") {
    return { kind: "refused", text: `${slug} has no task ${taskId} that its run runs.` }
  }
  if (outcome === "not-failed") {
    return {
      kind: "refused",
      text: `Task ${taskId} of ${slug} has not failed in its live run; nothing was retried.`,
    }
  }
  if (outcome !== "not-live") {
    return {
      kind: "refused",
      text: `Task ${taskId} of ${slug} was not retried: ${refusalReason(outcome.refused)}`,
    }
  }
  if (await runIsStoppable(root, slug)) {
    return {
      kind: "refused",
      text: `The run of ${slug} is stopping or past its task stage; retry ${taskId} once it has ended.`,
    }
  }
  if (!(await savedTaskFailed(root, slug, taskId))) {
    return {
      kind: "refused",
      text: `Task ${taskId} of ${slug} has not failed; nothing was retried.`,
    }
  }
  return {
    kind: "resume",
    text: `Resuming ${slug}: ${taskId} and every other failed task retry with a fresh budget.`,
  }
}

export type { TaskRetryRequest }
export { requestTaskRetry }
