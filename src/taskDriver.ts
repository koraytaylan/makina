/** The task driver a coordinator advances: stage dispatch, session recovery and landing of accepted work. */
import { saveCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  isRecoverableRoleSession,
  MAX_ROLE_SESSION_RECOVERIES,
  roleSessionLossLabel,
} from "./factoryRoleSessions.ts"
import { runStopRequested } from "./factoryStop.ts"
import type { TaskOutcome, TaskRunContext } from "./factoryTypes.ts"
import { revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { failTask } from "./taskFailure.ts"
import { advanceTaskGates } from "./taskGates.ts"
import { advanceTaskImplementation } from "./taskImplementation.ts"
import { landTask } from "./taskLanding.ts"
import type { TaskDriver, TaskProgress } from "./taskOrchestratorTypes.ts"
import { advanceTaskReview } from "./taskReview.ts"
import {
  assertOwnedTaskBranch,
  failureHistoryPacket,
  rethrowIfStopping,
  type TaskDriveState,
  TaskTerminalError,
  taskProgress,
  terminalTaskProgress,
} from "./taskRunState.ts"
import { implementationRole, removeDeveloper } from "./taskWorker.ts"

/** Only the task-orchestrator's native tool or the host's own stage drive invokes these transitions; the main scheduler waits. */
function createTaskDriver(context: TaskRunContext): TaskDriver {
  const state: TaskDriveState = {
    context,
    stage: initialTaskStage(context),
    accepted: false,
  }
  return {
    initial: taskProgress(
      state,
      `Task ready for its orchestrator.\n${failureHistoryPacket(context.tstate, context.deps)}`,
    ),
    advance: async (instructions, signal) => {
      context.deps = { ...context.deps, taskSignal: signal }
      try {
        signal.throwIfAborted()
        const progress = await advanceTaskWithSessionRecovery(state, instructions)
        if (!progress.done) {
          signal.throwIfAborted()
        }
        return progress
      } catch (error) {
        if (error instanceof TaskTerminalError) {
          return error.progress
        }
        if (context.tstate.stage === "done") {
          throw error
        }
        if (signal.aborted || (await runStopRequested(context.deps))) {
          // An interrupted tool call, lost coordinator or run stop is not a task failure: keep the
          // persisted stage and every retry budget, and retire only the interrupted worker.
          await removeDeveloper(context).catch((cleanupError: unknown) =>
            context.deps.log(
              `task ${context.task.id}: interrupted worker cleanup failed: ${errorMessage(cleanupError)}`,
            ),
          )
          throw error
        }
        return terminalTaskProgress(await failTask(context, errorMessage(error)))
      }
    },
  }
}

/** Resume at the persisted stage so a replacement orchestrator cannot replay landed or reviewed work. */
function initialTaskStage(context: TaskRunContext): TaskDriveState["stage"] {
  const persisted = context.tstate.stage
  if (persisted === "review" || persisted === "land") {
    return "review"
  }
  if (persisted === "gate" || context.task.status === "in_review") {
    return "gate"
  }
  if (implementationRole(context) === "architect") {
    return "architect"
  }
  return "develop"
}

/**
 * Retry one stage after its role session disappeared or never replied. Session
 * recovery draws from the task-level {@link MAX_ROLE_SESSION_RECOVERIES} budget,
 * shared with coordinator replacement, and never consumes the developer-retry
 * or merge budget; cancellation (the stage signal or a run stop) is never recovered.
 */
function advanceTaskWithSessionRecovery(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  return repeatSequentially(async () => {
    try {
      return await advanceTaskStage(state, instructions)
    } catch (error) {
      const { context } = state
      const { deps, tstate, checkpoint } = context
      await rethrowIfStopping(deps, error)
      if (!isRecoverableRoleSession(error)) {
        throw error
      }
      const recoveries = tstate.transientRetries + 1
      if (recoveries > MAX_ROLE_SESSION_RECOVERIES) {
        throw error
      }
      const condition = roleSessionLossLabel(error)
      tstate.transientRetries = recoveries
      await saveCheckpoint(deps.root, checkpoint)
      deps.log(
        `task ${context.task.id}: role session ${condition} at ${state.stage}; restarting the stage in a fresh session (${recoveries}/${MAX_ROLE_SESSION_RECOVERIES})`,
      )
      await roleMilestone(
        deps.api,
        deps.invokingSessionID,
        `Task ${context.task.id}: a ${state.stage} role session ${condition}; the host is restarting the stage in a fresh session.`,
        {
          task: context.task.id,
          stage: state.stage,
          recovery: recoveries,
        },
      )
      await removeDeveloper(context)
      return REPEAT
    }
  })
}

async function advanceTaskStage(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  switch (state.stage) {
    case "develop":
    case "architect":
      return advanceTaskImplementation(state, instructions)
    case "gate":
      return advanceTaskGates(state)
    case "review":
      return advanceTaskReview(state, instructions)
    case "land": {
      if (!state.accepted) {
        throw new Error("refused: landing requires independent review acceptance")
      }
      await assertOwnedTaskBranch(state.context, "land the task")
      if (
        (await revParse(state.context.worktree, "HEAD")) !== state.acceptedHead ||
        !(await statusClean(state.context.worktree))
      ) {
        throw new Error("Task checkout changed after review; refusing to land unverified work")
      }
      return terminalTaskProgress(await acceptTaskReview(state))
    }
    default:
      throw new Error("refused: unknown task stage")
  }
}

/**
 * Land an independently accepted task. A conflict replay's fresh acceptance
 * supersedes the outer accepted snapshot, so a landing restarted after a lost
 * session compares the checkout with the latest reviewed commit.
 */
async function acceptTaskReview(state: TaskDriveState): Promise<TaskOutcome> {
  const { context } = state
  const { task, statuses, deps, checkpoint, serialized, contract } = context
  await removeDeveloper(context)
  const landed = await landTask(deps, {
    checkpoint,
    task,
    serialized,
    statuses,
    contract,
    advanceReplay: advanceTaskWithSessionRecovery,
    onReplayAccepted: (head) => {
      state.acceptedHead = head
    },
  })
  if (!landed) {
    return failTask(context, "landing exhausted its merge budget")
  }
  statuses.set(task.id, "done")
  return { task, ok: true, detail: landed }
}

export { createTaskDriver }
