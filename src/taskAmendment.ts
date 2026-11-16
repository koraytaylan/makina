/** Escalates an architect's plan blocker to one plan amendment and adopts the amended record in the task branch. */

import { resolvedRoleModel, writeTaskStatus } from "./factoryContext.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { git, gitOk, shortOid } from "./git.ts"
import { mergeBranch } from "./gitMerge.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { noop } from "./noop.ts"
import { amendPlanForTask } from "./planAmendment.ts"
import { inPathTree } from "./planPaths.ts"
import { approvedPlanRef, restorePlanRecord } from "./planRecord.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import { failTask } from "./taskFailure.ts"
import {
  failureHistoryPacket,
  type TaskDriveState,
  taskProgress,
  terminalTaskProgress,
} from "./taskRunState.ts"
import { announceTaskStep, reportTaskStage } from "./taskStages.ts"
import { enterTaskStage } from "./taskWorker.ts"
import type { Plan } from "./types.ts"

/**
 * Escalate an architect-owned plan blocker to one plan amendment. An applied
 * amendment returns the task to its architect under the amended contract; a
 * declined, refused or already spent escalation fails the task with its cause.
 */
async function amendTaskPlan(state: TaskDriveState, evidence: string): Promise<TaskProgress> {
  const { context } = state
  const { deps, checkpoint, task, tstate, worktree, serialized } = context
  reportTaskStage(deps, task.id, "amend", { model: resolvedRoleModel(deps.config, "architect") })
  await announceTaskStep(
    deps,
    task.id,
    "asking the architect to amend the plan for this task",
    "amend",
  )
  const result = await amendPlanForTask({
    deps,
    checkpoint,
    taskId: task.id,
    taskWorktree: worktree,
    tstate,
    evidence: `${evidence}\n${failureHistoryPacket(tstate)}`,
    serialized,
  })
  if ("blocked" in result) {
    return terminalTaskProgress(
      await failTask(
        context,
        `Plan amendment not applied: ${result.blocked}; authorized stopped-run repair is required if the approved contract must change.\n${evidence}\n${failureHistoryPacket(tstate)}`,
      ),
    )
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
