/** Stages a host drives itself: the advance loop that replaces a coordinator, and the task stage reports it keeps. */
import { errorMessage } from "./errorMessage.ts"
import type { FactoryDeps, TaskOutcome, TaskRunContext } from "./factoryTypes.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { TaskDriveResult } from "./taskOrchestrator.ts"
import { outcomeStage } from "./taskOrchestratorReport.ts"
import type { TaskDriver } from "./taskOrchestratorTypes.ts"

/**
 * Advance `driver` to its verified terminal outcome with no coordinator: the driver's own budgets
 * bound the loop, and its session recovery still restarts a lost role. The result carries no
 * summary, because no model wrote one.
 * @throws {Error} What `driver` throws for a stop, or a refusal when it ends with no verified outcome.
 */
function driveHostStages(driver: TaskDriver, signal: AbortSignal): Promise<TaskDriveResult> {
  return repeatSequentially(async () => {
    const progress = await driver.advance("", signal)
    if (!progress.done) {
      return REPEAT
    }
    if (!progress.outcome) {
      throw new Error(`refused: host stages ended at ${progress.stage} with no verified outcome`)
    }
    return { outcome: progress.outcome, summary: "" }
  })
}

/** Tell the host's listener about one stage; a listener failure is logged and never changes the task. */
function reportTaskStage(deps: FactoryDeps, task: string, stage: string): void {
  try {
    deps.onTaskStage?.({ plan: deps.plan.slug, task, stage, at: Date.now() })
  } catch (error) {
    deps.log(`task ${task}: the ${stage} stage report failed: ${errorMessage(error)}`)
  }
}

/** Announce a stage of the task these deps drive; deps outside a host-driven task announce nothing. */
async function announceHostStage(deps: FactoryDeps, stage: string): Promise<void> {
  const { drivenTask: task } = deps
  if (task === undefined) {
    return
  }
  reportTaskStage(deps, task, stage)
  await roleMilestone(deps.api, deps.invokingSessionID, `Task ${task}: ${stage}.`, { task, stage })
}

/**
 * Report the outcome of the task these deps drive, if any; a recorded failure already published
 * its own milestone.
 */
async function finishHostStages(context: TaskRunContext, outcome: TaskOutcome): Promise<void> {
  const { deps, task, tstate } = context
  if (deps.drivenTask === undefined) {
    return
  }
  const stage = outcomeStage(outcome)
  reportTaskStage(deps, task.id, stage)
  if (tstate.stage === "failed") {
    return
  }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Task ${task.id} ${stage}: ${outcome.detail}`,
    {
      task: task.id,
      stage,
    },
  )
}

export { announceHostStage, driveHostStages, finishHostStages }
