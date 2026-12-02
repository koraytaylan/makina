/**
 * A review round that delivered no usable verdict: a scope that judged nothing, or a verdict that
 * cites lines the reviewed snapshot does not have. Both are judged again by fresh reviewers of the
 * same snapshot, a bounded number of times, before any architect is asked to resolve the review.
 */
import { resolve } from "node:path"
import { saveCheckpoint } from "./checkpoint.ts"
import { showIfPresent } from "./gitTree.ts"
import { relativeInside } from "./planPaths.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import { escalateTaskBlocker } from "./taskRetry.ts"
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
 * stand. A scope that judged nothing is reviewed again; a verdict that cites lines the reviewed
 * snapshot lacks is discarded and reviewed again, never handed to an architect.
 */
async function unusableRound(
  state: TaskDriveState,
  round: TaskReviewRound,
  reviewedHead: string,
): Promise<TaskProgress | undefined> {
  if (round.uncovered.length > 0 && round.findings.length === 0) {
    // No scope judged its range, so the review established no coverage and named no defect.
    return retryReviewDelivery(state, `of ${round.uncovered.join(", ")} delivered no valid verdict`)
  }
  const beyond = await findingsBeyondSnapshot(state.context.worktree, reviewedHead, round.findings)
  if (beyond.length > 0) {
    return discardMisplacedRound(state, beyond)
  }
  return undefined
}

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
  const contents = await Promise.all(
    located.map((candidate) => showIfPresent(worktree, head, candidate.path)),
  )
  return located
    .filter((candidate, index) => {
      const content = contents[index]
      return content !== undefined && candidate.line > lineCount(content)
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
 * Discard a round whose verdicts judged other code, and review the same snapshot again. The
 * delivered verdicts are dropped rather than reused under the same inputs key.
 */
function discardMisplacedRound(state: TaskDriveState, beyond: Finding[]): Promise<TaskProgress> {
  state.context.tstate.reviewRound = undefined
  const cited = beyond.map((finding) => finding.file).join("; ")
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

export { findingsBeyondSnapshot, unusableRound }
