/**
 * A review round that delivered no usable verdict: a scope that judged nothing, a rejection that
 * leaves no finding to fix, or a verdict that cites lines the reviewed snapshot does not have. Each
 * is judged again by fresh reviewers of the same snapshot, a bounded number of times, before any
 * architect is asked to resolve the review.
 */
import { resolve } from "node:path"
import { saveCheckpoint } from "./checkpoint.ts"
import type { TaskCheckpoint } from "./checkpointTypes.ts"
import { showIfPresent } from "./gitTree.ts"
import { relativeInside } from "./planPaths.ts"
import { mapBounded } from "./sequential.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import { escalateTaskBlocker } from "./taskRetry.ts"
import { advanceLedger } from "./taskReviewLedger.ts"
import type { TaskReviewRound } from "./taskReviewRound.ts"
import { type TaskDriveState, taskProgress } from "./taskRunState.ts"
import type { Finding } from "./types.ts"
import { findingLastLine, findingPath } from "./verdict.ts"

/**
 * How many fresh review rounds the host runs on the same snapshot after a round delivers no usable
 * verdict. A delivery failure is not a defect, so the range is reviewed again before any architect
 * is asked to resolve it; the budget is spent before that resolution is asked for.
 */
const MAX_REVIEW_DELIVERY_RETRIES = 2

/** A finding that names one line of a file, with that file and line resolved. */
interface LocatedFinding {
  finding: Finding
  path: string
  line: number
}

/**
 * The progress a round that delivered no usable verdict routes to, or undefined when its verdicts
 * stand. A scope that judged nothing is reviewed again; a rejection that leaves no finding to fix,
 * and a verdict that cites lines the reviewed snapshot lacks, are discarded and reviewed again,
 * never accepted and never handed to a fixer. Only once the fresh rounds are spent is an architect
 * asked to resolve the review, with a cause that names the findings the host `dropped` from the round.
 */
async function unusableRound(
  state: TaskDriveState,
  round: TaskReviewRound,
  reviewedHead: string,
  dropped: readonly Finding[],
): Promise<TaskProgress | undefined> {
  const empty = emptyRejections(state.context.tstate, round)
  if (empty.length > 0) {
    return discardEmptyRejections(state, empty, dropped)
  }
  if (round.uncovered.length > 0 && round.findings.length === 0) {
    // No scope judged its range, so the review established no coverage and named no defect.
    return retryReviewDelivery(state, `of ${round.uncovered.join(", ")} delivered no valid verdict`)
  }
  const misplaced = await misplacedScopes(state, round, reviewedHead)
  if (misplaced.beyond.length > 0) {
    return discardMisplacedRound(state, misplaced)
  }
  return undefined
}

/** Per-scope misplaced-line findings evaluated directly against each scope's unmerged verdict. */
async function misplacedScopes(
  state: TaskDriveState,
  round: TaskReviewRound,
  reviewedHead: string,
): Promise<{ scopes: string[]; beyond: Finding[] }> {
  const { worktree } = state.context
  const verdicts = state.context.tstate.reviewRound?.verdicts
  if (verdicts === undefined) {
    return {
      scopes: [],
      beyond: await findingsBeyondSnapshot(worktree, reviewedHead, round.findings),
    }
  }
  const entries = Object.entries(verdicts)
  const misplaced = new Set(
    await findingsBeyondSnapshot(
      worktree,
      reviewedHead,
      entries.flatMap(([, verdict]) => verdict.findings),
    ),
  )
  const scopes: string[] = []
  const beyond: Finding[] = []
  for (const [scope, verdict] of entries) {
    const invalid = verdict.findings.filter((finding) => misplaced.has(finding))
    if (invalid.length > 0) {
      scopes.push(scope)
      beyond.push(...invalid)
    }
  }
  return { scopes, beyond }
}

/**
 * The scopes whose rejection gives the round nothing to act on: the round keeps no finding, and
 * what its scopes resolved leaves no ledger entry open. Such a round cannot accept the work, since
 * a reviewer rejected it, and names no defect a fixer could close.
 */
function emptyRejections(
  tstate: Pick<TaskCheckpoint, "reviewLedger">,
  round: TaskReviewRound,
): string[] {
  if (round.rejected.length === 0 || round.findings.length > 0) {
    return []
  }
  const open = advanceLedger(tstate.reviewLedger ?? [], { resolved: round.resolved, findings: [] })
  if (open.length > 0) {
    return []
  }
  return round.rejected
}

/**
 * Discard the verdicts of the scopes whose rejection left nothing to fix, and review the same
 * snapshot again: fresh reviewers judge those scopes, and the other scopes' verdicts are reused.
 * Findings the host `dropped` are named as the host's drop, never as a reviewer that found nothing.
 */
function discardEmptyRejections(
  state: TaskDriveState,
  scopes: string[],
  dropped: readonly Finding[],
): Promise<TaskProgress> {
  for (const scope of scopes) {
    delete state.context.tstate.reviewRound?.verdicts[scope]
  }
  let left = " but left no finding to fix"
  if (dropped.length > 0) {
    const named = dropped.map((finding) =>
      [finding.title, finding.file].filter(Boolean).join(", at "),
    )
    left = `, but the host dropped every finding as about code the task did not change since the rejected snapshot (${named.join("; ")})`
  }
  return retryReviewDelivery(state, `of ${scopes.join(", ")} rejected the work${left}`)
}

/** Limit simultaneous Git reads since each one can hold a whole file. */
const SNAPSHOT_READ_SLOTS = 4

/**
 * The findings that cite a line past the end of their file in the reviewed commit. A reviewer that
 * quotes lines the judged snapshot does not have judged other code, so such a finding is no defect
 * of this snapshot and is never handed to an architect as one. A file the commit lacks is not
 * judged here, since a finding may name a file the change must add; a path outside the checkout
 * names no file of the commit and is not judged either.
 */
async function findingsBeyondSnapshot(
  worktree: string,
  head: string,
  findings: Finding[],
): Promise<Finding[]> {
  const located = findings
    .map((finding) => locate(worktree, finding))
    .filter((candidate): candidate is LocatedFinding => candidate !== undefined)
  const paths = [...new Set(located.map((candidate) => candidate.path))]
  const lengths = new Map<string, number>()
  await mapBounded(paths, SNAPSHOT_READ_SLOTS, async (path) => {
    const content = await showIfPresent(worktree, head, path)
    if (content !== undefined) {
      lengths.set(path, lineCount(content))
    }
  })
  return located
    .filter((candidate) => {
      const length = lengths.get(candidate.path)
      return length !== undefined && candidate.line > length
    })
    .map((candidate) => candidate.finding)
}

/**
 * The finding's file, as its path inside the checkout, and line, or undefined when it names no
 * line of a file there. A reviewer may cite the file by its absolute path in the checkout.
 */
function locate(worktree: string, finding: Finding): LocatedFinding | undefined {
  const line = findingLastLine(finding)
  const cited = findingPath(finding)
  if (line === undefined || cited === "" || cited.endsWith("/")) {
    return undefined
  }
  const path = relativeInside(worktree, resolve(worktree, cited))
  if (path === undefined) {
    return undefined
  }
  return { finding, path, line }
}

/** The number of lines in a file's text, a final line without its newline included. */
function lineCount(content: string): number {
  const lines = content.split("\n").length
  if (content.endsWith("\n")) {
    return lines - 1
  }
  return lines
}

/**
 * Discard only the scope verdicts whose findings cited lines missing from the reviewed snapshot,
 * preserving unaffected scopes for reuse; clears the full round only when no per-scope verdict
 * matches `beyond`.
 */
function discardMisplacedRound(
  state: TaskDriveState,
  misplaced: { scopes: string[]; beyond: Finding[] },
): Promise<TaskProgress> {
  const verdicts = state.context.tstate.reviewRound?.verdicts
  if (verdicts !== undefined && misplaced.scopes.length > 0) {
    for (const scope of misplaced.scopes) {
      delete verdicts[scope]
    }
  } else {
    state.context.tstate.reviewRound = undefined
  }
  const cited = misplaced.beyond.map((finding) => finding.file).join("; ")
  return retryReviewDelivery(state, `cited lines the reviewed snapshot does not have: ${cited}`)
}

/**
 * Review the same snapshot again with fresh reviewers after a review round delivered no usable
 * verdict; `detail` names what was wrong with it. The implementation is not at fault, so no failure
 * is recorded against it; the budget is spent before an architect is asked to resolve the review.
 */
async function retryReviewDelivery(state: TaskDriveState, detail: string): Promise<TaskProgress> {
  const { context } = state
  const { deps, tstate, checkpoint } = context
  const retries = (tstate.reviewRecoveries ?? 0) + 1
  if (retries > MAX_REVIEW_DELIVERY_RETRIES) {
    return escalateTaskBlocker(
      state,
      "review",
      `Independent review ${detail} after ${MAX_REVIEW_DELIVERY_RETRIES} fresh rounds; its coverage is unavailable`,
    )
  }
  tstate.reviewRecoveries = retries
  tstate.reviewAttempts += 1
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(
    `task ${context.task.id}: review ${detail}; the host reviews the same snapshot again with fresh reviewers (${retries}/${MAX_REVIEW_DELIVERY_RETRIES})`,
  )
  return taskProgress(
    state,
    `Independent review ${detail}; the host reviews the same snapshot again with fresh reviewers (${retries}/${MAX_REVIEW_DELIVERY_RETRIES}).`,
  )
}

export { findingsBeyondSnapshot, MAX_REVIEW_DELIVERY_RETRIES, unusableRound }
