/** One task implementation stage: the worker turn, its classification and discarded plan-record edits. */
import { excerpt } from "./excerpt.ts"
import { isRecoverableRoleSession } from "./factoryRoleSessions.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { dirtyPlanRecordPaths } from "./integrationEdits.ts"
import { restorePlanRecord } from "./planRecord.ts"
import type { TaskProgress } from "./taskOrchestratorTypes.ts"
import { rerouteTask } from "./taskRetry.ts"
import {
  failureHistoryPacket,
  focusedPacket,
  rethrowIfStopping,
  type TaskDriveState,
  taskProgress,
} from "./taskRunState.ts"
import {
  classifyWorkerError,
  classifyWorkerReply,
  developTask,
  implementationBrief,
  implementationRole,
  type WorkerReroute,
} from "./taskWorker.ts"

async function advanceTaskImplementation(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  const { context } = state
  const prompt = focusedPacket(
    context.deps,
    `${implementationBrief(context)}\n\n${failureHistoryPacket(context.tstate, context.deps)}`,
    instructions,
  )
  const turn = await implementationTurn(state, prompt, instructions)
  if ("progress" in turn) {
    return turn.progress
  }
  state.stage = "gate"
  return taskProgress(state, turn.reply)
}

/**
 * One implementation turn in the task's live (or a fresh) implementation
 * session, classified like every other implementation reply.
 * @returns The reroute's progress, or the reply of a turn that claims success.
 */
async function implementationTurn(
  state: TaskDriveState,
  prompt: string,
  instructions: string,
  note?: string,
): Promise<{ progress: TaskProgress } | { reply: string }> {
  const { context } = state
  let reply: string
  try {
    reply = await developTask(context, prompt, { instructions, note })
  } catch (error) {
    await rethrowIfStopping(context.deps, error)
    if (isRecoverableRoleSession(error)) {
      throw error
    }
    return {
      progress: await rerouteTask(
        state,
        classifyWorkerError(error, "Implementation session failed"),
      ),
    }
  }
  const reroute =
    (await discardedPlanRecordEdits(context)) ??
    classifyWorkerReply(
      reply,
      "Implementation did not return a valid report with attempted approaches and failure diagnostics.",
    )
  if (reroute) {
    return { progress: await rerouteTask(state, reroute) }
  }
  return { reply }
}

/** Bound on the edited plan-record paths named in the evidence of a discarded edit. */
const MAX_DISCARDED_RECORD_CHARACTERS = 600

/**
 * Discard plan-record edits an implementation turn left in the task checkout.
 * Only a recorded plan amendment may change the record, so the edits can never
 * reach a gate or a review; a worker's successful report beside them is false.
 * The turn becomes a reported plan blocker instead, which reaches the task's
 * architect, or the one plan amendment, rather than a review of unauthorized code.
 * @returns The plan-blocker reroute, or undefined when the record is untouched.
 */
async function discardedPlanRecordEdits(
  context: TaskRunContext,
): Promise<WorkerReroute | undefined> {
  const { worktree, deps } = context
  const paths = await dirtyPlanRecordPaths(worktree, deps.plan.relPath)
  if (paths.length === 0) {
    return undefined
  }
  await restorePlanRecord(worktree, deps.plan.relPath)
  const listed = excerpt(paths.join(", "), MAX_DISCARDED_RECORD_CHARACTERS)
  return {
    route: "escalate",
    evidence: `Plan contract blocker: the ${implementationRole(context)} edited protected plan record(s) (${listed}); the host discarded the edits because only a recorded plan amendment may change the record. If the approved contract must change, report blocker: plan with the source-backed correction.`,
    planBlocker: true,
  }
}

export { advanceTaskImplementation, implementationTurn }
