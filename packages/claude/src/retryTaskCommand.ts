/**
 * The retry of one failed task on the second host, which a failed task row's button on the dashboard
 * pane runs as the typed command does. A live run takes the task back into its task pool at once
 * (liveTaskRetry.ts); with no run live, the run resumes through the direct workflows, which retries
 * every failed task.
 */

import { runIsStoppable } from "@makina/core/checkpointLock.ts"
import { RETRY_TASK_COMMAND_NAME } from "@makina/core/commandText.ts"
import { checkoutRoot, loadDashboardPlans } from "@makina/core/dashboard.ts"
import { refusalReason } from "@makina/core/errorMessage.ts"
import { retryLiveTask } from "@makina/core/liveTaskRetry.ts"
import { argumentWords, commandUsage } from "./commandCatalog.ts"
import { CommandRefusal } from "./commandRefusal.ts"
import type { CommandContext } from "./commandSupport.ts"
import { boundDirectWorkflows } from "./directBinding.ts"
import { requireSessionId, runTargetSlug, startedLine } from "./directCommands.ts"

/** Whether the plan's saved run records the task as failed, which a resume retries. */
async function savedTaskFailed(root: string, slug: string, taskId: string): Promise<boolean> {
  const plan = (await loadDashboardPlans(root)).find((candidate) => candidate.slug === slug)
  return plan?.tasks.some((task) => task.id === taskId && task.status === "failed") === true
}

/**
 * Retries one failed task with a fresh budget. A live run takes it back into its task pool at once;
 * with no run live, the run is resumed, which retries every failed task. A task the run does not know,
 * one that has not failed, one its live run refuses to take back, and a run that is live but can no
 * longer take a task back are refused.
 */
async function runRetryTask(args: string, context: CommandContext): Promise<string> {
  const words = argumentWords(args)
  const [plan, taskId] = words
  if (words.length !== 2 || plan === undefined || taskId === undefined) {
    throw new CommandRefusal("invalid-arguments", `Usage: ${commandUsage(RETRY_TASK_COMMAND_NAME)}`)
  }
  const root = await checkoutRoot(context.projectDir)
  const slug = await runTargetSlug(root, plan)
  const outcome = await retryLiveTask(root, slug, taskId)
  if (outcome === "retried") {
    return `Retrying ${taskId} of ${slug} in its live run with a fresh budget.`
  }
  if (outcome === "unknown-task") {
    throw new CommandRefusal("command-failed", `${slug} has no task ${taskId} that its run runs.`)
  }
  if (outcome === "not-failed") {
    throw new CommandRefusal(
      "command-failed",
      `Task ${taskId} of ${slug} has not failed in its live run; nothing was retried.`,
    )
  }
  if (outcome !== "not-live") {
    throw new CommandRefusal(
      "command-failed",
      `Task ${taskId} of ${slug} was not retried: ${refusalReason(outcome.refused)}`,
    )
  }
  if (await runIsStoppable(root, slug)) {
    throw new CommandRefusal(
      "command-failed",
      `The run of ${slug} is stopping or past its task stage; retry ${taskId} once it has ended.`,
    )
  }
  if (!(await savedTaskFailed(root, slug, taskId))) {
    throw new CommandRefusal(
      "command-failed",
      `Task ${taskId} of ${slug} has not failed; nothing was retried.`,
    )
  }
  const sessionId = requireSessionId(context, RETRY_TASK_COMMAND_NAME)
  return startedLine(
    await boundDirectWorkflows().startImplementation({ sessionId, plan }),
    `Resuming ${slug}: ${taskId} and every other failed task retry with a fresh budget.`,
  )
}

export { runRetryTask }
