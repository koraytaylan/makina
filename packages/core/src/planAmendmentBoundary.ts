/** The amendment architect boundary: its checkout keeps its branch and HEAD, and every change outside the plan record must be a tracked record copy. */
import { type CheckoutState, restoreCheckout } from "./checkoutSnapshot.ts"
import { branchLabel } from "./factoryContext.ts"
import { gitOk, shortOid } from "./git.ts"
import { currentBranch, revParse } from "./gitRepository.ts"
import { diffNameOnly } from "./gitStatus.ts"
import { PlanAmendmentBoundaryError, type PlanAmendmentResult } from "./planAmendmentEscalation.ts"
import {
  type RecordCopies,
  recordCopySources,
  recordCopyTree,
} from "./planAmendmentRecordCopies.ts"
import { inPathTree } from "./planPaths.ts"

/** Describe how the architect moved the checkout's branch or HEAD, or nothing when it did not. */
async function movedCheckout(worktree: string, before: CheckoutState): Promise<string | undefined> {
  const branch = await currentBranch(worktree)
  if (branch !== before.branch) {
    return `switched the integration checkout from ${branchLabel(before.branch)} to ${branchLabel(branch)}; only the host moves the plan branch`
  }
  const head = await revParse(worktree, "HEAD")
  if (head !== before.head) {
    return `moved HEAD from ${shortOid(before.head)} to ${shortOid(head)}; only the host commits amendments`
  }
  return undefined
}

/**
 * Undo a boundary violation by restoring the clean pre-escalation checkout and
 * refuse the amendment uncommitted; the escalation stays spent.
 * @throws {PlanAmendmentBoundaryError} When the checkout was not clean before
 *   the escalation or the verified restore fails, leaving it for stopped-run
 *   recovery (fail closed).
 */
async function discardBoundaryViolation(
  worktree: string,
  before: CheckoutState,
  report: string,
  violation: string,
): Promise<PlanAmendmentResult> {
  if (await restoreCheckout(worktree, before, { allowDetached: before.branch === "" })) {
    return {
      report,
      rejected: `the architect ${violation}, so the amendment was discarded uncommitted and the checkout restored to ${shortOid(before.head)}`,
    }
  }
  throw new PlanAmendmentBoundaryError(
    `Plan amendment architect ${violation}; the integration checkout could not be restored to ${shortOid(before.head)}, so it is left for stopped-run recovery`,
  )
}

/**
 * Every path a plan amendment changed outside the plan record. Paths are read
 * NUL-delimited and untrimmed, so quoted or whitespace-bearing names are judged
 * literally rather than as Git's display form.
 */
async function pathsOutsidePlanRecord(worktree: string, planRelPath: string): Promise<string[]> {
  const [modified, untracked] = await Promise.all([
    // Without rename pairing, a staged move into the record also lists its deleted source.
    diffNameOnly(worktree, ["--no-renames", "HEAD"]),
    gitOk(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ])
  return [...modified, ...untracked.split("\0")]
    .filter(Boolean)
    .filter((path) => !inPathTree(path, planRelPath))
}
/**
 * The outside-record paths an amendment changed, all of them tracked copies of
 * a plan-record file, or the boundary it crossed. A copy is a tracked regular
 * file whose approved content equals a record file's, byte for byte or as the
 * same JSON value: a derived artifact, such as a check manifest the project's
 * own gates read, that must change with its source. Any other path outside the
 * record would smuggle in implementation or evidence edits.
 */
async function amendmentBoundary(
  worktree: string,
  planRelPath: string,
): Promise<{ copies: RecordCopies } | { violation: string }> {
  const outside = await pathsOutsidePlanRecord(worktree, planRelPath)
  if (outside.length === 0) {
    return { copies: new Map() }
  }
  const head = await recordCopyTree(worktree, planRelPath)
  const changed = new Set(outside)
  const copies = await recordCopySources(
    head.outside.filter((entry) => changed.has(entry.path)),
    head.record,
    head.sameContent,
  )
  const smuggled = outside.filter((path) => !copies.has(path))
  if (smuggled.length > 0) {
    return { violation: `changed paths outside the plan record: ${smuggled.join(", ")}` }
  }
  return { copies }
}

export { amendmentBoundary, discardBoundaryViolation, movedCheckout }
