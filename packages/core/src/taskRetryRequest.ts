/**
 * A person's request to retry one failed task, which both hosts answer in the same words: a live
 * run takes the task back into its task pool at once (liveTaskRetry.ts); with no run live and the
 * task is eligible in its saved run, the caller resumes the plan's ordinary task pool.
 */
import { basename, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { loadCheckpoint } from "./checkpoint.ts"
import { runIsStoppable } from "./checkpointLock.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { loadDashboardPlan } from "./dashboard.ts"
import { isTaskPacketPath, packetTasks } from "./dashboardTasks.ts"
import type { DashboardTask } from "./dashboardTypes.ts"
import { plainCauseText, refusalOf, refusalReason } from "./errorMessage.ts"
import { gitOk } from "./git.ts"
import { treeEntries } from "./gitTree.ts"
import { retryLiveTask } from "./liveTaskRetry.ts"
import { planDirPath, TASK_PACKETS_DIRECTORY } from "./planPaths.ts"
import { packetFilenameId } from "./planStatus.ts"
import { resolveTaskRetryBudget, retryBudget, retryRepairStep } from "./taskRetryHistory.ts"

/**
 * What a retry request came to. `retried`: the live run took the task back. `refused`: nothing was
 * retried, and `text` says why. `resume`: no run is live and the saved task is eligible, so the
 * caller resumes the run, and `text` is what it tells the person.
 */
type TaskRetryRequest =
  | { readonly kind: "retried"; readonly text: string }
  | { readonly kind: "refused"; readonly text: string }
  | { readonly kind: "resume"; readonly text: string }

function retryRefused(slug: string, taskId: string, refusal: string): TaskRetryRequest {
  return {
    kind: "refused",
    text: `Task ${taskId} of ${slug} was not retried: ${refusalReason(refusal)}`,
  }
}

/** An in-run amendment may change prerequisite edges without changing the published packet. */
async function savedRetryPacket(
  root: string,
  checkpoint: Checkpoint,
  task: DashboardTask,
): Promise<DashboardTask> {
  const { planApproved, slug } = checkpoint
  if (planApproved === undefined || retryBudget(checkpoint, task).kind !== "check-dependencies") {
    return task
  }
  const planDir = planDirPath("", slug)
  const entries = await treeEntries(root, planApproved, {
    recursive: true,
    paths: [join(planDir, TASK_PACKETS_DIRECTORY)],
  })
  const [packet, duplicate] = entries.filter(
    ({ path, type }) =>
      type === "blob" &&
      isTaskPacketPath(path.slice(planDir.length + 1)) &&
      packetFilenameId(basename(path)) === task.id,
  )
  if (packet !== undefined && duplicate === undefined) {
    const content = await gitOk(root, ["show", `${planApproved}:${packet.path}`])
    const [amended] = packetTasks([{ path: packet.path.slice(planDir.length + 1), content }])
    if (amended?.id === task.id && !amended.gated) {
      return amended
    }
  }
  throw new Error(refusalOf(`the saved amendment's packet for ${task.id} could not be read`))
}

/** Read-only check for a saved retry. The worker rechecks eligibility when it claims a task. */
async function savedTaskRetry(
  root: string,
  slug: string,
  taskId: string,
): Promise<TaskRetryRequest> {
  const plan = await loadDashboardPlan(root, slug)
  const issue = plan?.checkpointError ?? plan?.readError
  if (issue !== undefined) {
    return retryRefused(slug, taskId, issue)
  }
  const task = plan?.tasks.find((candidate) => candidate.id === taskId && !candidate.gated)
  if (task?.status !== "failed") {
    return {
      kind: "refused",
      text: `Task ${taskId} of ${slug} has not failed; nothing was retried.`,
    }
  }
  const checkpoint = plan?.checkpoint
  let budgetRefusal: string | undefined
  if (checkpoint !== undefined) {
    const packet = await savedRetryPacket(root, checkpoint, task)
    budgetRefusal = (await resolveTaskRetryBudget(root, checkpoint, packet)).refusal
  }
  if (!isDeepStrictEqual(await loadCheckpoint(root, slug), checkpoint)) {
    return retryRefused(slug, taskId, "the saved run changed during the retry check. Try again.")
  }
  if (budgetRefusal !== undefined) {
    return retryRefused(slug, taskId, `${budgetRefusal}. ${retryRepairStep(slug)}`)
  }
  return {
    kind: "resume",
    text: `Resuming ${slug} to retry ${taskId}. Other eligible failed tasks can also retry.`,
  }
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
  const outcome = await retryLiveTask(root, slug, taskId).catch((error: unknown) => ({
    refused: `could not check retry eligibility (${plainCauseText(error)})`,
  }))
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
    return retryRefused(slug, taskId, outcome.refused)
  }
  const saved = await savedTaskRetry(root, slug, taskId).catch((error: unknown) =>
    retryRefused(slug, taskId, `could not check retry eligibility (${plainCauseText(error)})`),
  )
  if (await runIsStoppable(root, slug)) {
    return {
      kind: "refused",
      text: `The run of ${slug} is stopping or past its task stage; retry ${taskId} once it has ended.`,
    }
  }
  return saved
}

export type { TaskRetryRequest }
export { requestTaskRetry }
