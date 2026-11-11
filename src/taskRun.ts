/** One task's run under its task orchestrator or its host's own stage drive: coordinator start and replacement, and the task's verified outcome. */
import { join } from "node:path"
import { saveCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY, PARENT_ID_KEY } from "./externalKeys.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import {
  finishTrackedSession,
  isRecoverableRoleSession,
  MAX_ROLE_SESSION_RECOVERIES,
  roleSessionLossLabel,
  roleTurnOptions,
  spawnTrackedSession,
} from "./factoryRoleSessions.ts"
import { reviewerRules } from "./factoryRoles.ts"
import { concurrentFailure, runStopRequested, stopCause } from "./factoryStop.ts"
import type { FactoryDeps, TaskOutcome, TaskRunContext, TaskRunOptions } from "./factoryTypes.ts"
import { MAKINA_PERMISSIONS } from "./permissions.ts"
import { architectTaskChecks } from "./planChecks.ts"
import { PLAN_ARCHITECTURE_DOCUMENT, PLAN_SCOPE_DOCUMENT } from "./planPaths.ts"
import { instructionBlock } from "./promptsInstructions.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { taskRoleApi } from "./sessionActivity.ts"
import type { SpawnOptions } from "./sessions.ts"
import { createTaskDriver } from "./taskDriver.ts"
import { failTask, stopTask } from "./taskFailure.ts"
import {
  driveTaskOrchestrator,
  type TaskDriveResult,
  TaskOrchestratorFailure,
} from "./taskOrchestrator.ts"
import { finishTaskOrchestrator } from "./taskOrchestratorReport.ts"
import type { TaskOrchestrator } from "./taskOrchestratorTypes.ts"
import { prepareTask } from "./taskPrepare.ts"
import { driveHostStages, finishHostStages } from "./taskStages.ts"
import { removeDeveloper } from "./taskWorker.ts"

/** One task through develop → gates → review → land within its retry and merge budgets. */
async function runTask(deps: FactoryDeps, options: TaskRunOptions): Promise<TaskOutcome> {
  const context = await prepareTask(deps, options)
  let outcome: TaskOutcome = {
    task: context.task,
    ok: false,
    detail: "host lifecycle failed before a task outcome was recorded",
  }
  let summary = "Task orchestration could not finish."
  const orchestration: { driven?: boolean } = {}
  try {
    const result = await driveTask(context, orchestration)
    if (result.cleanupError !== undefined) {
      // A verified failure keeps its recorded cause; only a landed task fails closed below.
      if (result.outcome.ok || context.tstate.stage !== "failed") {
        throw result.cleanupError
      }
      const unconfirmed = `coordinator finish unconfirmed: ${errorMessage(result.cleanupError)}`
      deps.log(`task ${context.task.id}: ${unconfirmed}`)
      outcome = { task: context.task, ...result.outcome }
      summary = `${result.summary}\n${unconfirmed}`
      return outcome
    }
    outcome = { task: context.task, ...result.outcome }
    ;({ summary } = result)
    return outcome
  } catch (error) {
    if (context.tstate.stage === "done") {
      outcome = { task: context.task, ok: true, detail: context.tstate.landingOid ?? "landed" }
      summary = `Task landed, but orchestrator lifecycle failed: ${errorMessage(error)}`
      throw error
    }
    summary = errorMessage(error)
    // A run stop interrupts role turns and the coordinator; it is not a task failure,
    // but a real failure that coincided with it is still named.
    if (await runStopRequested(deps)) {
      outcome = await stopTask(
        context,
        `${stopCause(deps)}${concurrentFailure(error, deps.signal)}`,
      )
      return outcome
    }
    outcome = await failTask(context, errorMessage(error))
    return outcome
  } finally {
    try {
      await removeDeveloper(context)
    } finally {
      if (context.deps.taskOrchestrator) {
        if (orchestration.driven !== true) {
          await finishTrackedSession(deps, deps.invokingSessionID, context.deps.taskOrchestrator.id)
        }
        await finishTaskOrchestrator(context.deps.taskOrchestrator, outcome, summary)
      }
      await finishHostStages(context, outcome)
    }
  }
}

/**
 * Drive the task to a verified outcome: through the host's own stages, with its role children
 * parented on the invoking chat, or through a coordinator.
 */
function driveTask(
  context: TaskRunContext,
  orchestration: { driven?: boolean },
): Promise<TaskDriveResult> {
  if (!context.deps.drivesStages) {
    return driveFreshOrchestrators(context, orchestration)
  }
  context.deps = { ...context.deps, drivenTask: context.task.id }
  const signal = context.deps.signal ?? new AbortController().signal
  return driveHostStages(createTaskDriver(context), signal)
}

/**
 * Drive a coordinator to a verified outcome, replacing a deleted or silent
 * coordinator session with a fresh one bound to the persisted task stage.
 * Replacements draw from the same task-level session-recovery budget as stage
 * restarts, are parented to the invoking chat with the run-level session API,
 * and never start after a run stop. A coordinator is untracked only once its
 * drive confirms the session finished; an unconfirmed finish stays in the stop
 * monitor's set so a later kill switch still interrupts it.
 * @returns The verified outcome with any unconfirmed coordinator finish as its `cleanupError`.
 */
function driveFreshOrchestrators(
  context: TaskRunContext,
  orchestration: { driven?: boolean },
): Promise<TaskDriveResult> {
  const { deps, checkpoint, tstate } = context
  return repeatSequentially(async () => {
    // Only a coordinator that reached its drive finishes itself; a replacement
    // spawned after a recovery must again be finished and untracked by runTask.
    orchestration.driven = false
    await startTaskOrchestrator(context)
    const orchestrator = context.deps.taskOrchestrator
    if (!orchestrator) {
      throw new Error("task orchestrator was not created")
    }
    orchestration.driven = true
    try {
      // An unconfirmed coordinator finish is returned with the verified outcome; runTask
      // keeps a recorded failure's cause and still fails a landed task closed.
      const result = await driveTaskOrchestrator(orchestrator, createTaskDriver(context))
      if (result.cleanupError === undefined) {
        deps.untrackSession?.(orchestrator.id)
      }
      return result
    } catch (caught) {
      const error = confirmedDriveError(deps, orchestrator.id, caught)
      // A deleted coordinator is a host-state failure, not a task failure; a landed or
      // recorded-failed task is terminal and never restarts in a fresh coordinator.
      const recoveries = tstate.transientRetries + 1
      if (
        !isRecoverableRoleSession(error) ||
        tstate.stage === "done" ||
        tstate.stage === "failed" ||
        recoveries > MAX_ROLE_SESSION_RECOVERIES ||
        (await runStopRequested(deps))
      ) {
        throw error
      }
      tstate.transientRetries = recoveries
      await saveCheckpoint(deps.root, checkpoint)
      deps.log(
        `task ${context.task.id}: orchestrator session ${roleSessionLossLabel(error)}; starting a fresh coordinator at ${tstate.stage} (${recoveries}/${MAX_ROLE_SESSION_RECOVERIES})`,
      )
      // Retire the dead coordinator's worker under its own scope before restoring run-level deps.
      await removeDeveloper(context)
      context.deps = deps
      return REPEAT
    }
  })
}

/**
 * A coordinator drive failure to judge: one after a confirmed coordinator
 * finish is untracked and judged as its driver error; one whose finish also
 * failed stays combined, tracked for the stop monitor and never recoverable.
 */
function confirmedDriveError(deps: FactoryDeps, orchestratorId: string, caught: unknown): unknown {
  if (!(caught instanceof TaskOrchestratorFailure && caught.coordinatorFinished)) {
    return caught
  }
  deps.untrackSession?.(orchestratorId)
  return caught.cause
}

/** Nest task workers under an explicitly titled coordinator, leaving plan-level work in the main chat. */
async function startTaskOrchestrator(context: TaskRunContext): Promise<void> {
  const { deps, task, worktree, tstate, checkpoint } = context
  const model = resolvedRoleModel(deps.config, "orchestrator")
  const spawn: SpawnOptions = {
    [PARENT_ID_KEY]: deps.invokingSessionID,
    title: `Task orchestrator: ${task.file}`,
    directory: deps.root,
    permissions: [
      ...reviewerRules(deps.plan),
      { action: MAKINA_PERMISSIONS.task, resource: "*", effect: "allow" },
    ],
    model,
    verification: [],
  }
  const id = await spawnTrackedSession(deps, spawn)
  const taskOrchestrator: TaskOrchestrator = {
    api: deps.api,
    id,
    parentId: deps.invokingSessionID,
    slug: task.id,
    file: task.file,
    worktree,
    toolCalling: deps.toolCalling,
    brief: `Approved plan: ${join(worktree, deps.plan.relPath, PLAN_SCOPE_DOCUMENT)}\nArchitecture: ${join(worktree, deps.plan.relPath, PLAN_ARCHITECTURE_DOCUMENT)}\nTask worktree: ${worktree}\n${instructionBlock(context.instructions, worktree)}\n\n# Task ${task.file} — ${task.title}\n\n${task.body.trim()}`,
    spawn,
    architectModel: resolvedRoleModel(deps.config, "architect"),
    architectGates: architectTaskChecks(deps.plan, task, deps.config),
    // A run stop cancels the coordinator's own turn, not only the stages it starts.
    turns: roleTurnOptions(deps, deps.signal, "orchestrator"),
    // Its read-only architect consultation is a role session the stop monitor must interrupt too.
    ...(deps.trackSession && { trackSession: deps.trackSession }),
    ...(deps.untrackSession && { untrackSession: deps.untrackSession }),
  }
  context.deps = {
    ...deps,
    api: taskRoleApi(deps.api, id),
    [INVOKING_SESSION_ID_KEY]: id,
    taskOrchestrator,
  }
  tstate.orchestratorSessionID = id
  await saveCheckpoint(deps.root, checkpoint)
}

export { runTask }
