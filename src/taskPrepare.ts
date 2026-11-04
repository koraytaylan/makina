/** Prepares a task's owned checkout: ownership checks, worktree attachment, a reviewable baseline and the task claim. */
import { saveCheckpoint, taskBranchName, taskState, taskWorktreePath } from "./checkpoint.ts"
import { assertOwnedBranchCheckout, writeTaskStatus } from "./factoryContext.ts"
import type { FactoryDeps, TaskRunContext, TaskRunOptions } from "./factoryTypes.ts"
import { pathPresent } from "./fsPath.ts"
import { gitOk, shortOid } from "./git.ts"
import { branchExists, branchHead } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { serializedWorktree } from "./gitWorktree.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { collectInstructionFiles } from "./promptsInstructions.ts"
import { AmbiguousReviewBaseline, restartTaskBranch, reviewBaseline } from "./reviewDiff.ts"
import { tokenRecorder } from "./tokenUsage.ts"

/** Refuse checkpoint paths outside task ownership, then attach and claim the task's checkout. */
async function prepareTask(deps: FactoryDeps, options: TaskRunOptions): Promise<TaskRunContext> {
  const { checkpoint, task, statuses, serialized, contract } = options
  const tstate = taskState(checkpoint, task.id)
  const { root, plan } = deps
  const worktree = taskWorktreePath(root, plan.slug, task.id)
  const taskBranch = taskBranchName(plan.slug, task.id)
  if (
    (tstate.worktree && tstate.worktree !== worktree) ||
    (tstate.branch && tstate.branch !== taskBranch)
  ) {
    throw new Error(
      `refused: task ${task.id} checkpoint points outside its owned worktree or branch`,
    )
  }
  const context: TaskRunContext = {
    deps: { ...deps, recordTokens: tokenRecorder(tstate, "tokens") },
    checkpoint,
    task,
    statuses,
    serialized,
    contract,
    tstate,
    worktree,
    taskBranch,
    developed: false,
    instructions: { agreements: [], readmes: [] },
  }
  tstate.worktree = context.worktree
  tstate.branch = context.taskBranch
  tstate.startedAt ??= Date.now()
  tstate.finishedAt = undefined
  await saveCheckpoint(root, checkpoint)
  await attachTaskWorktree(context)
  await ensureReviewableBaseline(context)
  await claimTask(context)
  context.instructions = await collectInstructionFiles(context.worktree, task.touches)
  return context
}

/**
 * Restart a task branch whose history cannot form one review baseline with the
 * plan tip, before any role runs. Repaired plans reattach branches that merged
 * an older lineage and a newer base; those bases conflict outside the plan
 * record, so review would fail only after the developer had finished. The
 * branch's prior commits (and any uncommitted work) stay on a preserved ref,
 * and the task restarts from the plan tip with fresh retry counters.
 */
async function ensureReviewableBaseline(context: TaskRunContext): Promise<void> {
  const { deps, checkpoint, task, worktree, tstate, serialized } = context
  const { root, plan, log } = deps
  try {
    await reviewBaseline(worktree, { planBranch: checkpoint.planBranch, planPath: plan.relPath })
    return
  } catch (error) {
    if (!(error instanceof AmbiguousReviewBaseline)) {
      throw error
    }
  }
  const planTip = await serialized(() => branchHead(root, checkpoint.planBranch))
  const prior = await restartTaskBranch({
    root,
    worktree,
    planTip,
    preservedRef: (oid) => `refs/makina/preserved/${plan.slug}/${task.id}/${oid}`,
    message: `chore: preserve task ${task.id} before restart`,
  })
  Object.assign(tstate, {
    stage: "registered",
    transientRetries: 0,
    gateAttempts: 0,
    gateFailureFingerprint: undefined,
    reviewAttempts: 0,
    mergeAttempts: 0,
    gateCorrections: 0,
    developerFailureCount: 0,
    developerFailures: undefined,
    implementation: undefined,
    architectTakenOver: false,
    failureReason: undefined,
  })
  await saveCheckpoint(root, checkpoint)
  log(
    `task ${task.id}: restarted from ${shortOid(planTip)} because its review baseline was ambiguous; prior commits preserved at refs/makina/preserved/${plan.slug}/${task.id}/${prior}`,
  )
}

/**
 * Preserve an existing task checkout or reattach its branch before creating a
 * new task branch. Worktree registration runs only under the process-wide
 * worktree serializer; the landing lock is held just long enough to read a
 * settled plan-branch tip, so a new branch never forks between a landing's
 * merge and its record commit.
 */
async function attachTaskWorktree(context: TaskRunContext): Promise<void> {
  const { root, log } = context.deps
  const { task, worktree, taskBranch, checkpoint, serialized } = context
  if (await pathPresent(worktree)) {
    // Only the task's own branch may be resumed; anything else at this path
    // (another checkout, a detached HEAD) would receive the task's commits.
    await assertOwnedBranchCheckout({
      worktree,
      branch: taskBranch,
      subject: `task ${task.id} checkout`,
      action: "resume the task",
    })
    log(`task ${task.id}: resuming in existing worktree`)
    return
  }
  if (await branchExists(root, taskBranch)) {
    await serializedWorktree(() => gitOk(root, ["worktree", "add", worktree, taskBranch]))
    log(`task ${task.id}: reattached worktree on ${taskBranch}`)
    return
  }
  const forkPoint = await serialized(() => branchHead(root, checkpoint.planBranch))
  await serializedWorktree(() =>
    gitOk(root, ["worktree", "add", "-b", taskBranch, worktree, forkPoint]),
  )
  log(`task ${task.id}: worktree on ${taskBranch}`)
}

/** Restore the host-owned packet before claiming work; failed tasks receive fresh retry counters. */
async function claimTask(context: TaskRunContext): Promise<void> {
  const { plan, log } = context.deps
  const { task, worktree, tstate } = context
  await restorePlanRecord(worktree, plan.relPath)
  if (task.status === "todo") {
    await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
    // A stopped task resumes on a branch that already carries its claim.
    if (!(await statusClean(worktree))) {
      await commitAll(worktree, `chore: claim task ${task.id}`)
    }
    return
  }
  if (task.status !== "failed") {
    return
  }
  tstate.gateAttempts = 0
  tstate.gateFailureFingerprint = undefined
  tstate.gateCorrections = 0
  tstate.failureReason = undefined
  tstate.reviewAttempts = 0
  tstate.mergeAttempts = 0
  tstate.transientRetries = 0
  tstate.developerFailureCount = 0
  tstate.architectTakenOver = false
  tstate.architectCorrections = 0
  tstate.amendmentAttempts = 0
  tstate.toolchainAmendments = 0
  tstate.implementation = undefined
  await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
  // A failed run whose failure record was never committed already carries the claim.
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: retry task ${task.id}`)
  }
  log(`task ${task.id}: retrying with a fresh budget`)
}

export { prepareTask }
