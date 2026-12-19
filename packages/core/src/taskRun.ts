/** One task's run under the host's own stage drive, and the task's verified outcome. */
import { errorMessage } from "./errorMessage.ts"
import { concurrentFailure, runStopRequested, stopCause } from "./factoryStop.ts"
import type { FactoryDeps, TaskOutcome, TaskRunOptions } from "./factoryTypes.ts"
import { fatalRunError } from "./selfRepair.ts"
import { createTaskDriver } from "./taskDriver.ts"
import { failTask, stopTask } from "./taskFailure.ts"
import { prepareTask } from "./taskPrepare.ts"
import { driveHostStages, finishHostStages } from "./taskStages.ts"
import { removeDeveloper } from "./taskWorker.ts"

/**
 * One task through develop → gates → review → land within its retry and merge budgets. The host
 * drives every stage itself, with the task's role sessions parented on the invoking chat.
 */
async function runTask(deps: FactoryDeps, options: TaskRunOptions): Promise<TaskOutcome> {
  const context = await prepareTask(deps, options)
  context.deps = { ...context.deps, drivenTask: context.task.id }
  let outcome: TaskOutcome = {
    task: context.task,
    ok: false,
    detail: "host lifecycle failed before a task outcome was recorded",
  }
  try {
    const signal = context.deps.signal ?? new AbortController().signal
    const result = await driveHostStages(createTaskDriver(context), signal)
    outcome = { task: context.task, ...result.outcome }
    return outcome
  } catch (error) {
    if (context.tstate.stage === "done") {
      outcome = { task: context.task, ok: true, detail: context.tstate.landingOid ?? "landed" }
      throw error
    }
    // A run stop interrupts role turns; it is not a task failure, but a real failure that
    // coincided with it is still named.
    if (await runStopRequested(deps)) {
      outcome = await stopTask(
        context,
        `${stopCause(deps)}${concurrentFailure(error, deps.signal)}`,
      )
      return outcome
    }
    const fault = fatalRunError(error, {
      step: `task ${context.task.id} at ${context.tstate.stage}`,
    })
    if (fault) {
      outcome = await stopTask(context, fault.message).catch((cleanupError: unknown) => {
        const detail = `${fault.message}. Could not preserve interrupted work: ${errorMessage(cleanupError)}`
        deps.log(detail)
        return { task: context.task, ok: false, stopped: true, detail }
      })
      throw fault
    }
    outcome = await failTask(context, errorMessage(error))
    return outcome
  } finally {
    try {
      if (context.developerSessionId) {
        await removeDeveloper(context)
      }
    } finally {
      await finishHostStages(context, outcome)
    }
  }
}

export { runTask }
