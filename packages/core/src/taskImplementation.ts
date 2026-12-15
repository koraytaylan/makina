/** One task implementation stage: the worker turn, its classification and discarded plan-record edits. */
import { excerpt } from "./excerpt.ts"
import { isRecoverableRoleSession } from "./factoryRoleSessions.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { dirtyPlanRecordPaths } from "./integrationEdits.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { reviewCorrectionPacket } from "./prompts.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import { rerouteTask } from "./taskRetry.ts"
import {
  failureHistoryPacket,
  rethrowIfStopping,
  type TaskDriveState,
  taskProgress,
} from "./taskRunState.ts"
import { keepTaskUpdate } from "./taskUpdate.ts"
import {
  classifyWorkerError,
  classifyWorkerReply,
  developTask,
  implementationBrief,
  implementationRole,
  implementationWork,
  type WorkerReroute,
} from "./taskWorker.ts"

async function advanceTaskImplementation(state: TaskDriveState): Promise<TaskProgress> {
  const { context } = state
  const { reviewCorrection } = state
  state.reviewCorrection = undefined
  const prompt =
    (reviewCorrection &&
      reviewCorrectionPacket(reviewCorrection, context.worktree, context.deps.toolCalling)) ||
    `${implementationBrief(context)}\n\n${failureHistoryPacket(context.tstate)}`
  const turn = await implementationTurn(state, prompt)
  if ("progress" in turn) {
    return turn.progress
  }
  state.stage = "gate"
  return taskProgress(state, turn.reply)
}

/**
 * One implementation turn in the task's live (or a fresh) implementation
 * session, classified like every other implementation reply. `judged` is told
 * once the turn's outcome is judged, before any reroute or consultation that
 * outcome leads to; a turn a stop or a lost session ended is never judged.
 * @returns The reroute's progress, or the reply of a turn that claims success.
 */
async function implementationTurn(
  state: TaskDriveState,
  prompt: string,
  { note, judged }: { note?: string; judged?: () => void } = {},
): Promise<{ progress: TaskProgress } | { reply: string }> {
  const { context } = state
  const workAtStart = await implementationWork(context)
  let reply: string
  try {
    reply = await developTask(context, prompt, { note, workAtStart })
  } catch (error) {
    await rethrowIfStopping(context.deps, error)
    if (isRecoverableRoleSession(error)) {
      throw error
    }
    judged?.()
    return {
      progress: await rerouteTask(
        state,
        classifyWorkerError(error, "Implementation session failed"),
      ),
    }
  }
  const claimed =
    (await discardedPlanRecordEdits(context)) ??
    classifyWorkerReply(
      reply,
      "Implementation did not return a valid report with attempted approaches and failure diagnostics.",
    )
  const reroute = (await stalledTurn(context, claimed)) ?? claimed
  judged?.()
  if (reroute) {
    return { progress: await rerouteTask(state, reroute) }
  }
  keepTaskUpdate(context.tstate, reply)
  return { reply }
}

/**
 * Judge a reported turn by what it left in the checkout, never by its words. Work review already
 * rejected cannot pass again, so reporting it COMPLETE reaches no gate or review, and from an
 * architect it is a dispute only the contract can decide, put to a plan amendment; an architect's
 * FAILED that changed nothing leaves a further architect only the same tree and evidence. A plan
 * blocker is neither, because an amendment changes the contract. A turn with no valid report, or a
 * failed session, is not a judgement and keeps its retry.
 * @returns The reroute that replaces the turn's own, or undefined when the turn stands.
 */
async function stalledTurn(
  context: TaskRunContext,
  claimed: WorkerReroute | undefined,
): Promise<WorkerReroute | undefined> {
  if (claimed && !claimed.reported) {
    return undefined
  }
  const { tstate } = context
  if (!claimed && tstate.rejectedWork === undefined) {
    return undefined
  }
  const role = implementationRole(context)
  const work = await implementationWork(context, "checking its checkout after its turn")
  if (!claimed && work === tstate.rejectedWork) {
    return {
      route: "escalate",
      stalled: true,
      disputed: true,
      evidence: `The ${role} reported COMPLETE on exactly the work independent review rejected, under the same approved contract; submitting it again cannot pass. The implementer and the review disagree under one contract: when a requirement the review enforced is one no approved check can prove, or contradicts another approved requirement, that requirement is the blocker; when the work is defective, the contract is not.`,
    }
  }
  if (claimed && role === "architect" && work === tstate.implementation?.workAtStart) {
    return {
      route: "escalate",
      stalled: true,
      evidence: `The architect reported failure and changed nothing:\n${claimed.evidence}`,
    }
  }
  return undefined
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
