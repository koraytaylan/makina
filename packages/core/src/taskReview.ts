/** Task review stage: the host review snapshot, the review round and its verdict routing. */
import { saveCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { writeTaskStatus } from "./factoryContext.ts"
import { blockingFindings, compactFindings } from "./factoryFindings.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { approvedPlanRef, restorePlanRecord } from "./planRecord.ts"
import {
  type ChangedLines,
  hasUncoveredLedgerEntry,
  type LaterChanges,
  laterChanges,
  touchedScopes,
} from "./reviewChangedLines.ts"
import { ReviewDeliveryError } from "./reviewDeliveryError.ts"
import { taskReviewDiff } from "./reviewDiff.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import { escalateTaskBlocker, retryTaskImplementation } from "./taskRetry.ts"
import { unusableRound } from "./taskReviewDelivery.ts"
import {
  advanceLedger,
  openLedger,
  rejectionChecklist,
  settleLaterFindings,
  uncoveredOpenFindings,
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
import type { Finding, Verdict } from "./types.ts"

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
  const { round, dropped } = settleRound(state, review.round, review.changed)
  const unusable = await unusableRound(state, round, reviewedHead, dropped)
  if (unusable !== undefined) {
    return unusable
  }
  const verdict = roundVerdict(round)
  state.context.tstate.reviewDispute = undefined
  if (verdict.verdict === "ACCEPT") {
    return acceptReviewVerdict(state, review.narrowedScopes, reviewedHead, verdict)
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
  context.tstate.rejectedWork = await implementationWork(
    context,
    "recording the rejected checkout state",
  )
  const evidence = rejectionChecklist(ledger)
  if (implementationRole(context) === "architect" && context.developerSessionId) {
    // The live architect holds the context, and a report-only diagnosis would forbid it to edit.
    state.reviewCorrection = evidence
  }
  return retryTaskImplementation(state, "review", evidence, minorCorrection(context, ledger))
}

function acceptReviewVerdict(
  state: TaskDriveState,
  narrowedScopes: readonly TaskReviewScope[] | undefined,
  reviewedHead: string,
  verdict: Verdict,
): TaskProgress | Promise<TaskProgress> {
  const { context } = state
  const openBefore = context.tstate.reviewLedger ?? []
  if (openBefore.length > 0 && narrowedScopes !== undefined) {
    const { remaining, uncovered } = uncoveredOpenFindings(
      openBefore,
      narrowedScopes,
      verdict.resolved,
    )
    if (uncovered.length > 0) {
      context.tstate.reviewAttempts += 1
      context.tstate.reviewLedger = remaining
      context.tstate.reviewRound = undefined
      context.tstate.reviewRejectedHead = reviewedHead
      context.tstate.reviewRejectedWhole = false
      return retryTaskImplementation(
        state,
        "review",
        `A narrowed later round cannot drop open findings outside its executed scopes:\n${rejectionChecklist(uncovered)}`,
        minorCorrection(context, remaining),
      )
    }
  }
  context.tstate.reviewLedger = undefined
  context.tstate.reviewRound = undefined
  context.tstate.reviewRejectedHead = undefined
  context.tstate.reviewRejectedWhole = undefined
  context.tstate.reviewRecoveries = 0
  state.accepted = true
  // The review's read-only guard already proved HEAD is this snapshot with a clean tree.
  state.acceptedHead = reviewedHead
  state.stage = "land"
  return taskProgress(state, JSON.stringify(verdict))
}

/** Corrections a task may be granted outside its retry budget for rounds that left only minor findings. */
const MAX_MINOR_CORRECTIONS = 2

/**
 * Whether this rejection's correction spends none of the task's retry budget: every class still
 * open is minor, and the task has such corrections left. The work is still rejected and fixed, and
 * only a later round with no finding accepts it; a task is just not failed, and its whole run sent
 * to a repair, over a remark its reviewers themselves ranked below a defect.
 */
function minorCorrection(context: TaskRunContext, ledger: Finding[]): { unbudgeted: boolean } {
  const { tstate, deps, task } = context
  const granted = tstate.minorCorrections ?? 0
  if (blockingFindings(ledger).length > 0 || granted >= MAX_MINOR_CORRECTIONS) {
    return { unbudgeted: false }
  }
  tstate.minorCorrections = granted + 1
  deps.log(
    `task ${task.id}: only minor findings are open, so this correction spends no retry (${tstate.minorCorrections}/${MAX_MINOR_CORRECTIONS})`,
  )
  return { unbudgeted: true }
}

/**
 * The round with the findings a later round may block the task with, and the findings dropped from
 * it. A finding about code the task did not change since its rejected snapshot is dropped and logged:
 * it is never a fix request, while the REJECT of the scope that reported it stands.
 */
function settleRound(
  state: TaskDriveState,
  round: TaskReviewRound,
  changed: ChangedLines | undefined,
): { round: TaskReviewRound; dropped: Finding[] } {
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
  return { round: { ...round, findings: kept }, dropped }
}

/**
 * The round's verdict: it accepts only when every delivered scope said ACCEPT and no finding is kept.
 * A rejection without a finding rests on the ledger entries its scopes left open; either verdict
 * closes what the scopes resolved.
 */
function roundVerdict(round: TaskReviewRound): Verdict {
  if (round.findings.length > 0 || round.rejected.length > 0) {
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
      /** Executed range scopes when a later round narrowed scopes without running cross-cutting. */
      narrowedScopes?: TaskReviewScope[]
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
 * Whether the approved contract revision is no longer the one the task's rejected work was judged
 * under. The round is then bounded like any later one, to the changes since the rejection and the
 * scopes its open findings cite, and its ledger tells the reviewers the contract moved: an
 * amendment answers those findings, so the code no round rejected is not sampled afresh for it.
 */
function contractChangedSinceRejection({ checkpoint, tstate }: TaskRunContext): boolean {
  const { rejectedWork } = tstate
  return rejectedWork !== undefined && contractOf(rejectedWork) !== approvedPlanRef(checkpoint)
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
): Promise<{ scopes: TaskReviewScope[]; crossCutting: boolean; narrowed: boolean }> {
  const allScopes = await reviewScopes(context, review)
  if (later === undefined) {
    return { scopes: allScopes, crossCutting: true, narrowed: false }
  }
  const open = context.tstate.reviewLedger ?? []
  const scopes = touchedScopes(allScopes, later.lines, open)
  const crossCutting = scopes.length >= 2 || hasUncoveredLedgerEntry(open, scopes)
  return {
    scopes,
    crossCutting,
    narrowed: scopes.length > 0 && scopes.length < allScopes.length && !crossCutting,
  }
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
  await commitAll(worktree, `chore: submit task ${task.id} for review`)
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
  const contractChanged = contractChangedSinceRejection(context)
  let later: LaterChanges | undefined
  if (tstate.reviewRejectedWhole === true) {
    later = await laterChanges(context, review)
  }
  // An amendment moves the contract under unchanged work, which its open findings are judged against again.
  if (later !== undefined && later.diff.trim() === "" && !contractChanged) {
    return { kind: "unchanged", reviewedHead }
  }
  const pinned = await pinnedReviewCheckout(context, reviewedHead)
  const ledger = openLedger(context, contractChanged)
  const { scopes, crossCutting, narrowed } = await selectReviewScopes(context, review, later)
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
  return {
    kind: "judged",
    round,
    reviewedHead,
    changed: later?.lines,
    ...(narrowed && { narrowedScopes: scopes }),
  }
}

export { advanceTaskReview }
