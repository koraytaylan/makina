/** The retry command, which retries one failed task of a plan with a fresh budget. */
import { RETRY_TASK_ARGUMENT_HINT, RETRY_TASK_COMMAND_TEXT } from "./commandText.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { commandArgument, retryTaskCommandPrefixPattern } from "./patterns.ts"
import { loadRunTarget } from "./pluginAdmission.ts"
import type { MakinaCommand, PluginWorkflows } from "./pluginContract.ts"
import { startPlanRun } from "./pluginImplementStart.ts"
import { notifier } from "./sessionActivity.ts"
import { type CommandRequest, sessionCheckoutRoot } from "./sessions.ts"
import { requestTaskRetry } from "./taskRetryRequest.ts"

/** The words of a command's argument text: any run of whitespace separates them. */
const ARGUMENT_SEPARATOR = /\s+/u

function retryCommandDefinition(workflows: PluginWorkflows): MakinaCommand {
  return {
    ...RETRY_TASK_COMMAND_TEXT,
    execute: (input) => retryTaskCommand(workflows, input),
  }
}

/**
 * Retry one failed task: a live run takes it back at once, and with no run live the run is resumed,
 * which can retry eligible failed tasks. Every outcome is a notice, never a model turn; a refusal names the
 * task and changes nothing.
 */
async function retryTaskCommand(workflows: PluginWorkflows, input: CommandRequest): Promise<void> {
  const { api, lifetime } = workflows
  const notify = notifier(api, input.sessionID)
  const words = commandArgument(input.prompt.text, retryTaskCommandPrefixPattern)
    .split(ARGUMENT_SEPARATOR)
    .filter((word) => word !== "")
  const [plan, taskId] = words
  if (words.length !== 2 || plan === undefined || taskId === undefined) {
    await notify.notice(
      `Usage: /${RETRY_TASK_COMMAND_TEXT.name} ${RETRY_TASK_ARGUMENT_HINT} — e.g. /${RETRY_TASK_COMMAND_TEXT.name} 1 add-math-functions`,
    )
    return
  }
  let root: string
  let directory: string
  let request: Awaited<ReturnType<typeof requestTaskRetry>>
  try {
    root = await sessionCheckoutRoot(api, input.sessionID, lifetime.signal)
    const target = (await loadRunTarget(root, plan)).plan
    directory = target.dir
    request = await requestTaskRetry(root, target.slug, taskId)
  } catch (error) {
    await notify.notice(`Makina implementation refused: ${refusalReason(errorMessage(error))}`)
    return
  }
  if (request.kind === "resume") {
    // The resume is the same start a typed /makina-implement makes, told in the retry's own words.
    await startPlanRun(workflows, {
      sessionId: input.sessionID,
      root,
      plan,
      expected: { root, directory },
      line: request.text,
    })
    return
  }
  await notify.notice(request.text)
}

export { retryCommandDefinition }
