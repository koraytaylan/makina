/** Settles a task that stopped or failed: its preserved work, bounded failure cause and failure records. */
import { saveCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { branchLabel, writeTaskStatus } from "./factoryContext.ts"
import type { TaskOutcome, TaskRunContext } from "./factoryTypes.ts"
import { gitOk } from "./git.ts"
import { branchHead, currentBranch, headAndBranch, resolveRevision } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { markCheckoutLeft } from "./taskCheckoutLeft.ts"
import { reportTaskStage } from "./taskStages.ts"
import { removeDeveloper, workIdentity } from "./taskWorker.ts"

/**
 * Keep a task interrupted by a stop or host fault resumable, with its stage and retry budgets.
 * Commit interrupted work only once the role is confirmed stopped.
 */
async function stopTask(context: TaskRunContext, cause: string): Promise<TaskOutcome> {
  const { deps, task, checkpoint, tstate } = context
  const session = context.developerSessionId
  let detail = `stopped at ${tstate.stage}: ${cause}`
  try {
    await removeDeveloper(context)
  } catch (error) {
    const reason = `interrupted worker cleanup failed: ${errorMessage(error)}`
    deps.log(`task ${task.id}: ${reason}`)
    detail += `; ${reason}`
    const head = await branchHead(deps.root, context.taskBranch)
    await markCheckoutLeft({ root: deps.root, checkpoint, tstate }, { head, session, reason })
    return { task, ok: false, stopped: true, detail }
  }
  await preserveInterruptedWork(context)
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(`task ${task.id}: stopped at ${tstate.stage} — ${cause}`)
  return { task, ok: false, stopped: true, detail }
}

/**
 * Whether `worktree` is still checked out on `context.taskBranch`, logging before skipping any
 * status commit when a role moved or detached it or the checkout cannot be read.
 */
async function onOwnedTaskBranch(context: TaskRunContext, uncommitted: string): Promise<boolean> {
  const { deps, task, worktree, taskBranch } = context
  try {
    const branch = (await headAndBranch(worktree))?.branch ?? (await currentBranch(worktree))
    if (branch === taskBranch) {
      return true
    }
    deps.log(
      `task ${task.id}: ${uncommitted} not committed, checkout is on ${branchLabel(branch)}, not ${taskBranch}`,
    )
    return false
  } catch (error) {
    deps.log(
      `task ${task.id}: ${uncommitted} not committed, checkout branch could not be read: ${errorMessage(error)}`,
    )
    return false
  }
}

/**
 * Leave an interrupted task checkout clean for an owned resume: abandon an
 * unfinished conflict merge (landing replays it), restore the host-owned plan
 * record, and commit any in-progress implementation work on the task branch.
 * A checkout left as found ({@link leftAsFound}) or off its owned branch is not touched.
 */
async function preserveInterruptedWork(context: TaskRunContext): Promise<void> {
  const { deps, task, worktree } = context
  if (leftAsFound(context, "interrupted work")) {
    return
  }
  if (!(await onOwnedTaskBranch(context, "interrupted work"))) {
    return
  }
  if ((await resolveRevision(worktree, "MERGE_HEAD")) !== undefined) {
    await gitOk(worktree, ["merge", "--abort"])
  }
  await restorePlanRecord(worktree, deps.plan.relPath)
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: preserve interrupted work on task ${task.id}`)
  }
}

/** Bound on the one-line cause a failed task keeps in its checkpoint, plan summary and log. */
const FAILURE_SUMMARY_CHARACTERS = 400

/**
 * The one-line cause a failed task records: whitespace collapsed and bounded.
 * A header line such as "Architect takeover failed at review:" names no cause on
 * its own, so the summary carries the evidence that follows it.
 */
function failureSummary(detail: string): string {
  return excerpt(detail.replace(/\s+/gu, " ").trim(), FAILURE_SUMMARY_CHARACTERS)
}

/** What a failure's cause ends with when the host left the task's checkout as it found it. */
const CHECKOUT_LEFT = "The host left the task checkout as it found it and committed nothing in it."

/**
 * Whether the host leaves the task's checkout as found. The checkpoint mark applies to every
 * context of the task. Log its reason and what the host therefore skips committing.
 */
function leftAsFound(context: TaskRunContext, uncommitted: string): boolean {
  const { deps, task, tstate } = context
  const reason = tstate.checkoutLeft?.reason
  if (reason === undefined) {
    return false
  }
  deps.log(
    `task ${task.id}: ${uncommitted} not committed, the checkout is left as found: ${reason}`,
  )
  return true
}

/**
 * Preserve failed work, record failure in the scheduler and checkpoint, and release its developer.
 * A checkout left as found ({@link leftAsFound}) is not touched: its failure is recorded in the
 * checkpoint alone, and the cause says so.
 */
async function failTask(context: TaskRunContext, cause: string): Promise<TaskOutcome> {
  const { deps, task, statuses, worktree, checkpoint, tstate } = context
  const { root, plan, log } = deps
  statuses.set(task.id, "failed")
  // Without it the failure is identified by its text, as before the identity was recorded.
  tstate.failedWork = await workIdentity(context).catch((error: unknown): undefined => {
    log(`task ${task.id}: failed work not fingerprinted: ${errorMessage(error)}`)
  })
  let detail = cause
  if (leftAsFound(context, "failure record")) {
    detail = `${cause}\n${CHECKOUT_LEFT}`
  } else if (await onOwnedTaskBranch(context, "failure record")) {
    // The failure record is best-effort, but a lost one is named for the operator.
    const recordLost = (error: unknown): void =>
      log(`task ${task.id}: failure record not committed: ${errorMessage(error)}`)
    let restored = true
    await restorePlanRecord(worktree, plan.relPath).catch((error: unknown) => {
      restored = false
      recordLost(error)
    })
    if (restored) {
      await writeTaskStatus(worktree, plan, task, { status: "failed" }).catch(recordLost)
      await commitAll(worktree, `chore: mark task ${task.id} failed`).catch(recordLost)
    }
  }
  tstate.stage = "failed"
  tstate.finishedAt = Date.now()
  tstate.failureReason = failureSummary(detail)
  await saveCheckpoint(root, checkpoint)
  log(`task ${task.id}: failed — ${tstate.failureReason}`)
  if (deps.drivenTask !== undefined) {
    reportTaskStage(deps, task.id, "failed", { note: detail })
  }
  await roleMilestone(
    deps.api,
    { id: deps.invokingSessionID, outcome: true },
    `Task ${task.id} failed: ${detail}`,
    {
      task: task.id,
      stage: "failed",
    },
  )
  await removeDeveloper(context)
  return { task, ok: false, detail }
}

export { failTask, failureSummary, stopTask }
