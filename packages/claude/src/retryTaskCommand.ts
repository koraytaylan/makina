/**
 * The retry of one failed task on the second host, which a failed task row's button on the dashboard
 * pane runs as the typed command does. A live run takes the task back into its task pool at once
 * (liveTaskRetry.ts); with no run live, the run resumes through the direct workflows, which can
 * retry eligible failed tasks.
 */

import { RETRY_TASK_COMMAND_NAME } from "@makina/core/commandText.ts"
import { checkoutRoot } from "@makina/core/dashboard.ts"
import { requestTaskRetry } from "@makina/core/taskRetryRequest.ts"
import { argumentWords, commandUsage } from "./commandCatalog.ts"
import { CommandRefusal } from "./commandRefusal.ts"
import type { CommandContext } from "./commandSupport.ts"
import { boundDirectWorkflows } from "./directBinding.ts"
import { requireSessionId, runTarget, startedLine } from "./directCommands.ts"

/**
 * Retries one failed task with a fresh budget, as the core's retry request judges it: a live run takes
 * it back into its task pool at once; with no run live, the run is resumed, which can retry eligible
 * failed tasks. Every other outcome is a refusal naming the task.
 */
async function runRetryTask(args: string, context: CommandContext): Promise<string> {
  const words = argumentWords(args)
  const [plan, taskId] = words
  if (words.length !== 2 || plan === undefined || taskId === undefined) {
    throw new CommandRefusal("invalid-arguments", `Usage: ${commandUsage(RETRY_TASK_COMMAND_NAME)}`)
  }
  const root = await checkoutRoot(context.projectDir)
  const target = await runTarget(root, plan)
  const request = await requestTaskRetry(root, target.slug, taskId)
  if (request.kind === "refused") {
    throw new CommandRefusal("command-failed", request.text)
  }
  if (request.kind === "retried") {
    return request.text
  }
  const sessionId = requireSessionId(context, RETRY_TASK_COMMAND_NAME)
  return startedLine(
    await boundDirectWorkflows().startImplementation({
      sessionId,
      plan,
      expected: { root, directory: target.dir },
    }),
    request.text,
  )
}

export { runRetryTask }
