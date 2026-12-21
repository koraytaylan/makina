/** Prepares a task's owned checkout, the task's scripted setup: ownership checks, worktree attachment, a reviewable baseline and the task claim. */
import { saveCheckpoint, taskBranchName, taskState, taskWorktreePath } from "./checkpoint.ts"
import { errorMessage, isRefusal, refusalOf, refusalReason } from "./errorMessage.ts"
import { REVIEWER_SESSION_ID_KEY } from "./externalKeys.ts"
import { assertOwnedBranchCheckout, writeTaskStatus } from "./factoryContext.ts"
import { runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, TaskRunContext, TaskRunOptions } from "./factoryTypes.ts"
import { pathPresent } from "./fsPath.ts"
import { gitOk, shortOid } from "./git.ts"
import { branchExists, branchHead } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitChanges } from "./gitTree.ts"
import { serializedWorktree } from "./gitWorktree.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { collectInstructionFiles } from "./promptsInstructions.ts"
import { AmbiguousReviewBaseline, restartTaskBranch, reviewBaseline } from "./reviewDiff.ts"
import { forEachSequentially } from "./sequential.ts"
import { assertCheckoutNotLeft } from "./taskCheckoutLeft.ts"
import { contractDriftWarning } from "./taskContractDrift.ts"
import { landedDependenciesMissing, mergeLandedDependencies } from "./taskDependencies.ts"
import { failureToRetry, recordRetry } from "./taskRetryHistory.ts"
import { reportTaskStage } from "./taskStages.ts"
import { tokenRecorder } from "./tokenUsage.ts"

/** The setup steps of a task, in order; each is named in the stage reports and in its failure. */
const SETUP_STEPS: readonly (readonly [string, (context: TaskRunContext) => Promise<void>])[] = [
  ["ownership", assertOwnedTaskPaths],
  ["checkpoint", recordTaskStart],
  ["worktree", attachUsableWorktree],
  ["baseline", ensureReviewableBaseline],
  ["dependencies", carryLandedDependencies],
  ["claim", claimTask],
  ["contract", checkContractDrift],
  ["instructions", collectTaskInstructions],
]

/** Run a task's setup steps with no model, each announced before it runs. */
async function prepareTask(deps: FactoryDeps, options: TaskRunOptions): Promise<TaskRunContext> {
  const context = taskRunContext(deps, options)
  await forEachSequentially(SETUP_STEPS, async ([step, run]) => {
    reportTaskStage(deps, context.task.id, "setup", { note: step })
    await run(context).catch(async (error: unknown) => {
      throw await setupFailure(deps, context.task.id, step, error)
    })
  })
  return context
}

/**
 * A setup step's failure as a stage-driving host reports it: the task, the step and the cause, with
 * the original kept as the cause and a refusal still a refusal; under a run stop the task reads
 * stopped, never failed. Any other host keeps the error as it is.
 */
async function setupFailure(
  deps: FactoryDeps,
  task: string,
  step: string,
  error: unknown,
): Promise<unknown> {
  const cause = errorMessage(error)
  const named = `setup: ${step}: ${refusalReason(cause)}`
  let stage = "failed"
  if (await runStopRequested(deps)) {
    stage = "stopped"
  }
  reportTaskStage(deps, task, stage, { note: named })
  if (isRefusal(cause)) {
    return new Error(refusalOf(`task ${task} ${named}`), { cause: error })
  }
  return new Error(`task ${task} ${named}`, { cause: error })
}

/** The context of one task run; building it touches nothing. */
function taskRunContext(deps: FactoryDeps, options: TaskRunOptions): TaskRunContext {
  const { checkpoint, task, statuses, serialized, contract } = options
  const tstate = taskState(checkpoint, task.id)
  const { root, plan } = deps
  const worktree = taskWorktreePath(root, plan.slug, task.id)
  const taskBranch = taskBranchName(plan.slug, task.id)
  return {
    deps: {
      ...deps,
      recordTokens: tokenRecorder(tstate, { total: "tokens", stages: "tokenStages" }),
    },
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
    retried: failureToRetry(tstate),
  }
}

/** Refuse checkpoint paths outside task ownership. */
function assertOwnedTaskPaths({ task, tstate, worktree, taskBranch }: TaskRunContext) {
  if (
    (tstate.worktree && tstate.worktree !== worktree) ||
    (tstate.branch && tstate.branch !== taskBranch)
  ) {
    return Promise.reject(
      new Error(`refused: task ${task.id} checkpoint points outside its owned worktree or branch`),
    )
  }
  return Promise.resolve()
}

/** Persist the task's owned paths and start before any Git work. */
async function recordTaskStart(context: TaskRunContext): Promise<void> {
  const { deps, checkpoint, tstate } = context
  tstate.worktree = context.worktree
  tstate.branch = context.taskBranch
  tstate.startedAt ??= Date.now()
  tstate.finishedAt = undefined
  await saveCheckpoint(deps.root, checkpoint)
}

async function collectTaskInstructions(context: TaskRunContext): Promise<void> {
  context.instructions = await collectInstructionFiles(context.worktree, context.task.touches)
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
  const { deps, checkpoint, worktree } = context
  try {
    await reviewBaseline(worktree, {
      planBranch: checkpoint.planBranch,
      planPath: deps.plan.relPath,
    })
    return
  } catch (error) {
    if (!(error instanceof AmbiguousReviewBaseline)) {
      throw error
    }
  }
  await restartTask(context, "its review baseline was ambiguous")
}

/** Move a task's branch to the plan tip with fresh retry counters, its prior commits and uncommitted work kept on a preserved ref. */
async function restartTask(context: TaskRunContext, reason: string): Promise<void> {
  const { deps, checkpoint, task, worktree, tstate, serialized } = context
  const { root, plan, log } = deps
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
    rejectedWork: undefined,
    failureReason: undefined,
    reviewLedger: undefined,
    reviewRound: undefined,
    reviewRejectedHead: undefined,
    reviewRejectedWhole: undefined,
    reviewRecoveries: 0,
    reviewDispute: undefined,
    disputedWork: undefined,
    [REVIEWER_SESSION_ID_KEY]: undefined,
    failedWork: undefined,
    architectCorrections: 0,
    consultations: 0,
    minorCorrections: 0,
    amendmentAttempts: 0,
    toolchainAmendments: 0,
    update: undefined,
  })
  await saveCheckpoint(root, checkpoint)
  log(
    `task ${task.id}: restarted from ${shortOid(planTip)} because ${reason}; prior commits preserved at refs/makina/preserved/${plan.slug}/${task.id}/${prior}`,
  )
}

/**
 * Bring a saved branch up to the dependencies that landed after it forked, which a resumed task
 * would otherwise be judged without, by gates no role of the task may fix. Work that conflicts with
 * them restarts from the plan tip. A merged tree was never gated or reviewed, so a task saved past
 * implementation returns to its gates.
 */
async function carryLandedDependencies(context: TaskRunContext): Promise<void> {
  const { deps, checkpoint, task, worktree, tstate, serialized } = context
  const missing = await landedDependenciesMissing(worktree, task, checkpoint)
  if (missing.length === 0) {
    return
  }
  const planTip = await serialized(() => branchHead(deps.root, checkpoint.planBranch))
  const merge = { taskId: task.id, planTip, planPath: deps.plan.relPath }
  if ((await mergeLandedDependencies(worktree, merge)) === "conflicted") {
    await restartTask(context, `its work conflicts with landed ${missing.join(", ")}`)
    return
  }
  if (tstate.stage === "review" || tstate.stage === "land") {
    tstate.stage = "gate"
  }
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(`task ${task.id}: merged ${shortOid(planTip)} to carry landed ${missing.join(", ")}`)
}

/** Attach the task's worktree, then refuse one the host left as found. */
async function attachUsableWorktree(context: TaskRunContext): Promise<void> {
  await attachTaskWorktree(context)
  assertCheckoutNotLeft(context)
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

/**
 * Restore the host-owned packet before claiming work; failed tasks receive fresh retry budgets. A
 * granted retry is recorded here, with those budgets, so a setup that refused before the claim
 * spent none.
 */
async function claimTask(context: TaskRunContext): Promise<void> {
  const { plan, log, root } = context.deps
  const { task, worktree, tstate } = context
  await restorePlanRecord(worktree, plan.relPath)
  if (task.status === "todo") {
    await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
    // A stopped task resumes on a branch that already carries its claim.
    if (!(await statusClean(worktree))) {
      await commitChanges(worktree, `chore: claim task ${task.id}`)
    }
    return
  }
  if (task.status !== "failed") {
    return
  }
  recordRetry(tstate, context.retried)
  tstate.gateAttempts = 0
  tstate.gateFailureFingerprint = undefined
  tstate.gateCorrections = 0
  tstate.failureReason = undefined
  tstate.reviewAttempts = 0
  tstate.reviewRecoveries = 0
  tstate.mergeAttempts = 0
  tstate.transientRetries = 0
  tstate.developerFailureCount = 0
  tstate.architectCorrections = 0
  tstate.consultations = 0
  tstate.amendmentAttempts = 0
  tstate.minorCorrections = 0
  tstate.toolchainAmendments = 0
  tstate.implementation = undefined
  // The review ledger and the snapshot it judged are convergence state, not a
  // budget: a retry refreshes the budgets only, so the next round still knows
  // which defect classes are open and judges the changes since the rejection.
  await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
  // A failed run whose failure record was never committed already carries the claim.
  if (!(await statusClean(worktree))) {
    await commitChanges(worktree, `chore: retry task ${task.id}`)
  }
  await saveCheckpoint(root, context.checkpoint)
  log(`task ${task.id}: retrying with a fresh budget`)
}

/** Hand a branch carrying an unapproved contract change to an architect, warned, before any role runs. */
async function checkContractDrift(context: TaskRunContext): Promise<void> {
  const { checkpoint, deps, tstate, worktree } = context
  context.contractDrift = await contractDriftWarning(
    worktree,
    checkpoint.planBranch,
    deps.plan.relPath,
  )
  if (context.contractDrift) {
    tstate.architectTakenOver = true
    await saveCheckpoint(deps.root, checkpoint)
  }
}

export { prepareTask }
