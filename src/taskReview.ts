/** Task review stage: the host review snapshot, the review round and its verdict routing. */
import { saveCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { writeTaskStatus } from "./factoryContext.ts"
import { compactFindings } from "./factoryFindings.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { restorePlanRecord } from "./planRecord.ts"
import {
  type ChangedLines,
  type LaterChanges,
  laterChanges,
  touchedScopes,
} from "./reviewChangedLines.ts"
import { ReviewDeliveryError } from "./reviewDeliveryError.ts"
import { taskReviewDiff } from "./reviewDiff.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import { escalateTaskBlocker, retryTaskImplementation } from "./taskRetry.ts"
import {
  advanceLedger,
  rejectionChecklist,
  reviewLedgerSection,
  settleLaterFindings,
} from "./taskReviewLedger.ts"
import { judgeReviewRound, reviewScopes, type TaskReviewRound } from "./taskReviewRound.ts"
import type { TaskReviewScope } from "./taskReviewScopes.ts"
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

async function advanceTaskReview(state: TaskDriveState): Promise<TaskProgress> {
  let review: TaskReview
  try {
    review = await requestTaskReview(state.context)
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
  if (review.kind === "unchanged") {
    return retryTaskImplementation(
      state,
      "review",
      `The task has not changed since independent review rejected snapshot ${review.reviewedHead}; a review of the same code would only repeat that rejection. Change the rejected work to close the open review findings, or report the blocker.\n${rejectionChecklist(state.context.tstate.reviewLedger ?? [])}`,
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
    state.context.tstate.reviewRound = undefined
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
  context.tstate.reviewRound = undefined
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

/**
 * One independent task review. A judged snapshot carries its round and the lines a later round
 * may block on; a snapshot with no change since the rejected one is not judged again at all.
 */
type TaskReview =
  | {
      kind: "judged"
      /** What the round judged: the scopes that delivered, their findings and the ranges they missed. */
      round: TaskReviewRound
      /** Commit the reviewer judged; HEAD still equals it with a clean tree after cleanup. */
      reviewedHead: string
      /** The lines changed since the rejected snapshot; undefined when a first round or unmeasured. */
      changed: ChangedLines | undefined
    }
  | { kind: "unchanged"; reviewedHead: string }

/** The host's provenance of the reviewed snapshot: the whole change, or the change since a rejected one. */
function reviewProvenance(
  review: { head: string; base: string; bases: string[] },
  rejectedHead: string | undefined,
): string {
  if (rejectedHead !== undefined) {
    return `# Host review provenance\nSnapshot: ${review.head}\nComparison: the changes since the rejected snapshot ${rejectedHead}; the rest of the change was judged in an earlier round.\nOnly this plan's independently protected records and tool lockfiles are omitted.`
  }
  return `# Host review provenance\nSnapshot: ${review.head}\nAll best common ancestors: ${review.bases.join(", ")}\nComparison base: ${review.base}\nOnly this plan's independently protected records and tool lockfiles are omitted; all implementation changes, including paths outside touches, remain in the diff.`
}

/**
 * Whether the task still runs under the approved contract its rejection judged. A plan amendment
 * changes the contract without changing the reviewed diff, so the rejection no longer bounds the
 * review and the whole change is judged again.
 */
async function sameApprovedContract(
  context: TaskRunContext,
  rejectedWork: string | undefined,
): Promise<boolean> {
  if (rejectedWork === undefined) {
    return false
  }
  return contractOf(await implementationWork(context)) === contractOf(rejectedWork)
}

/** The approved contract a `content@contract` work identity names. */
function contractOf(work: string): string {
  return work.slice(work.lastIndexOf("@") + 1)
}

/**
 * The scopes one round judges. A first round judges every scope and the cross-cutting one. A later
 * round judges only the scopes the change since the rejected snapshot touches, and the cross-cutting
 * scope only when two or more of them changed, since it compares scopes with one another.
 */
async function selectReviewScopes(
  context: TaskRunContext,
  review: { base: string; head: string },
  later: LaterChanges | undefined,
): Promise<{ scopes: TaskReviewScope[]; crossCutting: boolean }> {
  const allScopes = await reviewScopes(context, review)
  if (later === undefined) {
    return { scopes: allScopes, crossCutting: true }
  }
  const scopes = touchedScopes(allScopes, later.lines, context.tstate.reviewLedger ?? [])
  return { scopes, crossCutting: scopes.length >= 2 }
}

/** Commits the task's changes as the review snapshot, hook-free, so the reviewer judges exactly the tree the gates proved. */
async function commitReviewSnapshot(context: TaskRunContext): Promise<void> {
  const { deps, task, worktree } = context
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Task ${task.id}: committing its changes for review.`,
    { stage: "review" },
  )
  await commitAll(worktree, `chore: submit task ${task.id} for review`, { withoutHooks: true })
}

/**
 * Commit the task's review snapshot after restoring the approved plan record.
 * Each configured reviewer gets a fresh read-only session, one verdict-format retry, and cleanup.
 * A change too large for one reviewer is judged in bounded scopes, each by its own fresh
 * reviewer, and the scopes' findings are aggregated into the task's defect classes. After a
 * rejection, only the change since the rejected snapshot is judged, in the scopes it touches.
 */
async function requestTaskReview(context: TaskRunContext): Promise<TaskReview> {
  const { deps, task, worktree, checkpoint, tstate } = context
  const { log, plan, root } = deps
  // The host commits the review snapshot on HEAD, so HEAD must be the owned branch.
  await assertOwnedTaskBranch(context, "submit the task for review")
  await restorePlanRecord(worktree, plan.relPath)
  await writeTaskStatus(worktree, plan, task, { status: "in_review" })
  if (!(await statusClean(worktree))) {
    await commitReviewSnapshot(context)
  }
  tstate.stage = "review"
  await saveCheckpoint(root, checkpoint)
  const stage = reviewStageDetail(context)
  await taskStage(deps, "review", stage)
  const review = await taskReviewDiff(worktree, {
    planBranch: checkpoint.planBranch,
    planPath: plan.relPath,
  })
  const { head: reviewedHead } = review
  let later: LaterChanges | undefined
  if (
    tstate.reviewRejectedWhole === true &&
    (await sameApprovedContract(context, tstate.rejectedWork))
  ) {
    later = await laterChanges(context, review)
  }
  if (later !== undefined && later.diff.trim() === "") {
    return { kind: "unchanged", reviewedHead }
  }
  const pinned = await pinnedReviewCheckout(context, reviewedHead)
  const ledger = reviewLedgerSection(context, later)
  const { scopes, crossCutting } = await selectReviewScopes(context, review, later)
  const { model } = stage
  let reviewers = `a fresh read-only subagent on ${model} judges the diff`
  if (scopes.length > 0) {
    let judges = scopes.length
    if (crossCutting) {
      judges += 1
    }
    reviewers = `${judges} fresh read-only subagents on ${model} judge bounded scopes of the diff`
  }
  log(`task ${task.id}: review ${stage.note} — ${reviewers}`)
  const changesOnly = later !== undefined
  const diff = later?.diff ?? review.diff
  let rejectedHead: string | undefined
  if (later !== undefined) {
    rejectedHead = tstate.reviewRejectedHead
  }
  const provenance = reviewProvenance(review, rejectedHead)
  const round = await judgeReviewRound(
    { context, pinned, diff, ledger, provenance, changesOnly, crossCutting },
    scopes,
  )
  return { kind: "judged", round, reviewedHead, changed: later?.lines }
}

export { advanceTaskReview, MAX_REVIEW_DELIVERY_RETRIES }
