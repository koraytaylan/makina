/** Task review stage: the host review snapshot, the review round and its verdict routing. */
import { saveCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { writeTaskStatus } from "./factoryContext.ts"
import { compactFindings } from "./factoryFindings.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { type ChangedLines, laterChangedLines } from "./reviewChangedLines.ts"
import { ReviewDeliveryError } from "./reviewDeliveryError.ts"
import { taskReviewDiff } from "./reviewDiff.ts"
import type { TaskProgress } from "./taskOrchestratorTypes.ts"
import { escalateTaskBlocker, retryTaskImplementation } from "./taskRetry.ts"
import {
  advanceLedger,
  rejectionChecklist,
  reviewLedgerSection,
  settleLaterFindings,
} from "./taskReviewLedger.ts"
import { judgeReviewRound, reviewScopes, type TaskReviewRound } from "./taskReviewRound.ts"
import { pinnedReviewCheckout, reviewStageDetail } from "./taskReviewVerdict.ts"
import {
  assertOwnedTaskBranch,
  rethrowIfStopping,
  type TaskDriveState,
  taskProgress,
  taskStage,
} from "./taskRunState.ts"
import { implementationRole, implementationWork } from "./taskWorker.ts"
import type { Verdict } from "./types.ts"

/**
 * How many fresh review rounds the host runs on the same snapshot after a round's scopes deliver
 * no verdict. A delivery failure is not a defect, so the range is reviewed again before any
 * architect is asked to resolve it; the budget is spent before that resolution is asked for.
 */
const MAX_REVIEW_DELIVERY_RETRIES = 2

async function advanceTaskReview(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  let review: TaskReview
  try {
    review = await requestTaskReview(state.context, instructions)
  } catch (error) {
    await rethrowIfStopping(state.context.deps, error)
    if (!(error instanceof ReviewDeliveryError)) {
      throw error
    }
    return escalateTaskBlocker(
      state,
      "review",
      `Independent review session failed: ${errorMessage(error)}`,
    )
  }
  const { reviewedHead } = review
  const round = settleRound(state, review.round, review.changed)
  if (round.uncovered.length > 0 && round.findings.length === 0) {
    // No scope judged its range, so the review established no coverage and named no defect.
    return retryReviewDelivery(state, round.uncovered)
  }
  const verdict = roundVerdict(round)
  if (verdict.verdict === "ACCEPT") {
    state.context.tstate.reviewLedger = undefined
    state.context.tstate.reviewRejectedHead = undefined
    state.context.tstate.reviewRejectedWhole = undefined
    state.context.tstate.reviewRecoveries = 0
    state.accepted = true
    // The review's read-only guard already proved HEAD is this snapshot with a clean tree.
    state.acceptedHead = reviewedHead
    state.stage = "land"
    return taskProgress(state, JSON.stringify(verdict))
  }
  const { context } = state
  context.tstate.reviewAttempts += 1
  const ledger = advanceLedger(context.tstate.reviewLedger ?? [], {
    resolved: verdict.resolved,
    findings: compactFindings(verdict.findings),
  })
  context.tstate.reviewLedger = ledger
  context.tstate.reviewRejectedHead = reviewedHead
  context.tstate.reviewRejectedWhole = round.uncovered.length === 0
  context.tstate.rejectedWork = await implementationWork(context)
  const evidence = rejectionChecklist(ledger)
  if (implementationRole(context) === "architect" && context.developerSessionId) {
    // The live architect holds the context, and a report-only diagnosis would forbid it to edit.
    state.reviewCorrection = evidence
  }
  return retryTaskImplementation(state, "review", evidence)
}

/**
 * The round with the findings a later round may block the task with. A finding about code the
 * task did not change since its rejected snapshot is dropped and logged, never a rejection.
 */
function settleRound(
  state: TaskDriveState,
  round: TaskReviewRound,
  changed: ChangedLines | undefined,
): TaskReviewRound {
  const { kept, dropped } = settleLaterFindings(
    round.findings,
    state.context.tstate.reviewLedger ?? [],
    changed,
  )
  if (dropped.length > 0) {
    state.context.deps.log(
      `task ${state.context.task.id}: review dropped ${dropped.length} finding(s) about code the task did not change since the rejected snapshot: ${dropped.map((finding) => finding.title).join("; ")}`,
    )
  }
  return { ...round, findings: kept }
}

/** The round's verdict: findings force a rejection, and an accepted scope closes what it resolved. */
function roundVerdict(round: TaskReviewRound): Verdict {
  if (round.findings.length > 0) {
    return { verdict: "REJECT", findings: round.findings, ...resolvedOf(round) }
  }
  return { verdict: "ACCEPT", findings: round.findings, ...resolvedOf(round) }
}

/** The ledger entries the round's scopes closed, when they closed any. */
function resolvedOf(round: TaskReviewRound): { resolved?: string[] } {
  if (round.resolved.length === 0) {
    return {}
  }
  return { resolved: round.resolved }
}

/**
 * Review the same snapshot again with fresh reviewers after a round's scopes delivered no verdict.
 * The implementation is not at fault, so no failure is recorded against it; the budget is spent
 * before an architect is asked to resolve the delivery.
 */
async function retryReviewDelivery(
  state: TaskDriveState,
  uncovered: string[],
): Promise<TaskProgress> {
  const { context } = state
  const { deps, tstate, checkpoint } = context
  const retries = (tstate.reviewRecoveries ?? 0) + 1
  const scopes = uncovered.join(", ")
  if (retries > MAX_REVIEW_DELIVERY_RETRIES) {
    return escalateTaskBlocker(
      state,
      "review",
      `Independent review of ${scopes} delivered no valid verdict after ${MAX_REVIEW_DELIVERY_RETRIES} fresh rounds; its coverage is unavailable`,
    )
  }
  tstate.reviewRecoveries = retries
  tstate.reviewAttempts += 1
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(
    `task ${context.task.id}: review of ${scopes} delivered no valid verdict; the host reviews the same snapshot again with fresh reviewers (${retries}/${MAX_REVIEW_DELIVERY_RETRIES})`,
  )
  return taskProgress(
    state,
    `Independent review of ${scopes} delivered no valid verdict; the range stays unreviewed and the host reviews the same snapshot again with fresh reviewers (${retries}/${MAX_REVIEW_DELIVERY_RETRIES}).`,
  )
}

/** One independent task review: its verdict, if valid, and the snapshot it judged. */
interface TaskReview {
  /** What the round judged: the scopes that delivered, their findings and the ranges they missed. */
  round: TaskReviewRound
  /** Commit the reviewer judged; HEAD still equals it with a clean tree after cleanup. */
  reviewedHead: string
  /** The lines changed since the rejected snapshot; undefined when a first round or unmeasured. */
  changed: ChangedLines | undefined
}

/**
 * Commit the task's review snapshot after restoring the approved plan record.
 * Each configured reviewer gets a fresh read-only session, one verdict-format retry, and cleanup.
 * A change too large for one reviewer is judged in bounded scopes, each by its own fresh
 * reviewer, and the scopes' findings are aggregated into the task's defect classes.
 */
async function requestTaskReview(context: TaskRunContext, instructions = ""): Promise<TaskReview> {
  const { deps, task, worktree, checkpoint, tstate } = context
  const { log, plan, root } = deps
  // The host commits the review snapshot on HEAD, so HEAD must be the owned branch.
  await assertOwnedTaskBranch(context, "submit the task for review")
  await restorePlanRecord(worktree, plan.relPath)
  await writeTaskStatus(worktree, plan, task, { status: "in_review" })
  if (!(await statusClean(worktree))) {
    // Hook-free, so the snapshot the reviewer judges is exactly the tree the gates proved.
    await commitAll(worktree, `chore: submit task ${task.id} for review`, { withoutHooks: true })
  }
  tstate.stage = "review"
  await saveCheckpoint(root, checkpoint)
  const stage = reviewStageDetail(context)
  await taskStage(deps, "review", stage)
  const review = await taskReviewDiff(worktree, {
    planBranch: checkpoint.planBranch,
    planPath: plan.relPath,
  })
  const { diff, head: reviewedHead } = review
  const pinned = await pinnedReviewCheckout(context, reviewedHead)
  const ledger = await reviewLedgerSection(context, review)
  const { model } = stage
  const scopes = await reviewScopes(context, review)
  let reviewers = `a fresh read-only subagent on ${model} judges the diff`
  if (scopes.length > 0) {
    reviewers = `${scopes.length + 1} fresh read-only subagents on ${model} judge bounded scopes of the diff`
  }
  log(`task ${task.id}: review ${stage.note} — ${reviewers}`)
  const provenance = `# Host review provenance\nSnapshot: ${reviewedHead}\nAll best common ancestors: ${review.bases.join(", ")}\nComparison base: ${review.base}\nOnly this plan's independently protected records and tool lockfiles are omitted; all implementation changes, including paths outside touches, remain in the diff.`
  const round = await judgeReviewRound(
    { context, pinned, diff, instructions, ledger, provenance },
    scopes,
  )
  let changed: ChangedLines | undefined
  if (context.tstate.reviewRejectedWhole === true) {
    changed = await laterChangedLines(context, review)
  }
  return { round, reviewedHead, changed }
}

export { advanceTaskReview, MAX_REVIEW_DELIVERY_RETRIES }
