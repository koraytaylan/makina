/** Escalates an architect's plan blocker to one plan amendment and adopts the amended record in the task branch. */

import { saveCheckpoint } from "./checkpoint.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { resolvedRoleModel, writeTaskStatus } from "./factoryContext.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { git, gitOk, shortOid } from "./git.ts"
import { mergeBranch } from "./gitMerge.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { noop } from "./noop.ts"
import { amendPlanForTask, noAmendmentReason } from "./planAmendment.ts"
import { inPathTree } from "./planPaths.ts"
import { approvedPlanRef, restorePlanRecord } from "./planRecord.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import { failTask } from "./taskFailure.ts"
import {
  failureHistoryPacket,
  type TaskDriveState,
  taskProgress,
  terminalTaskProgress,
} from "./taskRunState.ts"
import { announceTaskStep, reportTaskStage } from "./taskStages.ts"
import { enterTaskStage, implementationWork } from "./taskWorker.ts"
import type { Plan } from "./types.ts"

/**
 * Escalate an architect-owned plan blocker to one plan amendment. An applied
 * amendment returns the task to its architect under the amended contract; a
 * declined, refused or already spent escalation fails the task with its cause.
 * When the architect stood by work the review rejected (`disputed`) and the
 * amendment architect left the record unchanged, the record stands and the two
 * roles still disagree, so the work goes once to fresh gates and a fresh review
 * of the whole change, told of that ruling.
 */
async function amendTaskPlan(
  state: TaskDriveState,
  evidence: string,
  { disputed }: { disputed?: boolean } = {},
): Promise<TaskProgress> {
  const { context } = state
  const { deps, checkpoint, task, tstate, worktree, serialized } = context
  const work = await implementationWork(context, "recording the checkout state before escalating")
  if (disputed && tstate.disputedWork === work) {
    return terminalTaskProgress(
      await failTask(
        context,
        `Review rejected again the work its architect stands by, after a plan amendment architect left the approved record unchanged: the review and the architect disagree under one contract, and a person or an authorized stopped-run repair must settle which is right.\n${evidence}`,
      ),
    )
  }
  reportTaskStage(deps, task.id, "amend", { model: resolvedRoleModel(deps.config, "architect") })
  await announceTaskStep(
    deps,
    task.id,
    "asking the architect to amend the plan for this task",
    "amend",
  )
  const result = await amendPlanForTask({
    deps: { ...deps, plan: context.contract.plan },
    checkpoint,
    taskId: task.id,
    taskWorktree: worktree,
    tstate,
    evidence: `${evidence}\n${failureHistoryPacket(tstate)}`,
    serialized,
  })
  if ("unchanged" in result && disputed) {
    return reviewDisputedWork(state, { ruling: result.unchanged, work })
  }
  if ("unchanged" in result) {
    return failUnamendedTask(context, noAmendmentReason(result.unchanged), evidence)
  }
  if ("blocked" in result) {
    return failUnamendedTask(context, result.blocked, evidence)
  }
  await adoptAmendedPlan(context, result.plan)
  state.accepted = false
  state.acceptedHead = undefined
  await enterTaskStage(state, "architect")
  return taskProgress(
    state,
    `The plan amendment architect amended the approved plan record and recorded it in the plan's authorization record; implement the task under the amended contract.\n${failureHistoryPacket(tstate)}`,
  )
}

/** Fail the task whose plan blocker no amendment resolved, naming why none was applied. */
async function failUnamendedTask(
  context: TaskRunContext,
  blocked: string,
  evidence: string,
): Promise<TaskProgress> {
  return terminalTaskProgress(
    await failTask(
      context,
      `Plan amendment not applied: ${blocked}; authorized stopped-run repair is required if the approved contract must change.\n${evidence}`,
    ),
  )
}

/**
 * Put work its architect stands by to fresh gates and a fresh review of the whole change, after a
 * plan amendment architect left the approved record unchanged. The rejection no longer bounds the
 * review, and the ledger tells the reviewers of the ruling. The same work rejected again is not
 * disputed a second time: it fails the task before another amendment architect is spent.
 */
async function reviewDisputedWork(
  state: TaskDriveState,
  { ruling, work }: { ruling: string; work: string },
): Promise<TaskProgress> {
  const { context } = state
  const { deps, checkpoint, task, tstate } = context
  tstate.reviewDispute = excerpt(ruling, MAX_ROLE_SUMMARY_CHARACTERS)
  tstate.disputedWork = work
  tstate.rejectedWork = undefined
  tstate.reviewRejectedWhole = undefined
  await saveCheckpoint(deps.root, checkpoint)
  const notice = `task ${task.id}: the plan amendment architect left the approved record unchanged, so the work its architect stands by goes to fresh gates and a fresh review of the whole change`
  deps.log(notice)
  await roleMilestone(deps.api, deps.invokingSessionID, notice, { task: task.id, stage: "gate" })
  state.accepted = false
  state.acceptedHead = undefined
  state.stage = "gate"
  return taskProgress(state, notice)
}

/**
 * Make an amended plan this task's and every later task's contract, and bring
 * the amended record into the task branch by merging the approved revision.
 * Conflicts confined to the plan record resolve to the approved revision, since
 * the host owns that record. A conflict in any other path is real work the task
 * shares with tasks landed since it forked: the merge is abandoned and only the
 * approved record is adopted, leaving that conflict to the landing's own
 * resolution, replay and fresh gates and review.
 */
async function adoptAmendedPlan(context: TaskRunContext, plan: Plan): Promise<void> {
  const { checkpoint, worktree } = context
  const amended = plan.tasks.find((candidate) => candidate.id === context.task.id)
  if (!amended) {
    throw new Error(`refused: the amended plan no longer defines task ${context.task.id}`)
  }
  context.contract.plan = plan
  context.deps = { ...context.deps, plan }
  context.task = { ...amended, status: context.task.status }
  const { task } = context
  await restorePlanRecord(worktree, plan.relPath)
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: preserve work on task ${task.id} before the plan amendment`)
  }
  const approved = approvedPlanRef(checkpoint)
  const message = `chore: adopt amended plan record for task ${task.id}`
  const merge = await mergeBranch(worktree, approved, message)
  if (merge.code !== 0) {
    if (merge.conflicts.length === 0) {
      await git(worktree, ["merge", "--abort"]).catch(noop)
      throw new Error(
        `task ${task.id} could not adopt the amended plan revision ${shortOid(approved)}: ${merge.stderr || merge.stdout}`,
      )
    }
    if (merge.conflicts.some((path) => !inPathTree(path, plan.relPath))) {
      await gitOk(worktree, ["merge", "--abort"])
    }
    await restorePlanRecord(worktree, plan.relPath, approved)
    await commitAll(worktree, message)
  }
  await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: claim task ${task.id} under the amended plan`)
  }
}

export { amendTaskPlan }
