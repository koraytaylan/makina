import { executionPath } from "./executionFields.ts"
import { git, gitOk } from "./git.ts"
import { diffOmittingLockfiles, isLockfile } from "./gitMerge.ts"
import { exitFailure } from "./gitProcess.ts"
import { BRANCH_REF_PREFIX, branchHead, OBJECT_ID_PATTERN, revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll, commitTree, mergeTree, NO_MERGE_BASE_EXIT_CODE } from "./gitTree.ts"
import { inPathTree, PLAN_RECORDS_ROOT } from "./planPaths.ts"
import { foldSequentially } from "./sequential.ts"

/** A pinned, complete implementation diff; protected plan records are independently restored and verified. */
interface TaskReviewDiff {
  head: string
  base: string
  bases: string[]
  diff: string
}

/** A review baseline: the virtual base every review diff is measured from, and the bases it merges. */
interface ReviewBaseline {
  head: string
  base: string
  bases: string[]
}

/**
 * Every best common ancestor of `left` and `right`, sorted.
 * @throws {Error} Naming the missing ancestry when the histories are disjoint, or
 * carrying Git's diagnostics for any other failure, so review always fails closed.
 */
async function mergeBases(worktree: string, left: string, right: string): Promise<string[]> {
  const args = ["merge-base", "--all", left, right]
  const result = await git(worktree, args)
  const bases = result.stdout.trim().split("\n").filter(Boolean).sort()
  if (result.code === 0 && bases.length > 0) {
    return bases
  }
  const disjoint =
    result.code === 0 ||
    (result.code === NO_MERGE_BASE_EXIT_CODE && bases.length === 0 && !result.stderr.trim())
  if (disjoint) {
    throw new Error("Review has no common implementation ancestry")
  }
  throw exitFailure(args, worktree, result)
}

/** Git writes disposable objects only: no refs, index, checkout or saved run is moved. */
async function mergeReviewBases(
  worktree: string,
  left: string,
  right: string,
  planPath: string,
): Promise<string> {
  const { code, tree, conflicts } = await mergeTree(worktree, left, right)
  if (
    code !== 0 &&
    (conflicts.length === 0 || conflicts.some((path) => !omittedReviewPath(path, planPath)))
  ) {
    throw new AmbiguousReviewBaseline(
      `Cannot construct an unambiguous review baseline from inherited changes: ${conflicts.join(", ")}`,
    )
  }
  return await commitTree(worktree, tree, [left, right], "chore: disposable virtual review base")
}

function omittedReviewPath(path: string, planPath: string): boolean {
  return inPathTree(path, planPath) || isLockfile(path)
}

/** Pin both tips together. Separate reads retain each lookup's own diagnostic on failure. */
async function reviewTips(worktree: string, branch: string, revision = "HEAD") {
  const ref = `${BRANCH_REF_PREFIX}${branch}`
  const result = await git(worktree, [
    "rev-parse",
    "--revs-only",
    "--end-of-options",
    `${revision}^{commit}`,
    `${ref}^{commit}`,
  ])
  const [head = "", integration = "", ...rest] = result.stdout.trim().split("\n")
  if (
    result.code === 0 &&
    rest.length === 0 &&
    OBJECT_ID_PATTERN.test(head) &&
    OBJECT_ID_PATTERN.test(integration)
  ) {
    return { head, integration }
  }
  return {
    head: await revParse(worktree, revision),
    integration: await branchHead(worktree, branch),
  }
}

/**
 * Raised when the best common ancestors of a review cannot be combined into one
 * baseline without a conflict outside the plan record, so no review diff exists.
 */
export class AmbiguousReviewBaseline extends Error {}

/**
 * Combine ALL best ancestors of the plan integration tip and `head` into one
 * virtual base, without computing a diff; the review's provenance is this base.
 * The integration side is the local branch `planBranch` by its full ref, so a same-named tag never replaces it.
 * @throws {AmbiguousReviewBaseline} When the bases conflict outside the plan record.
 */
export async function reviewBaseline(
  worktree: string,
  input: { planBranch: string; planPath: string; head?: string },
): Promise<ReviewBaseline> {
  const { planBranch, planPath } = input
  if (!(executionPath(planPath) && planPath.startsWith(`${PLAN_RECORDS_ROOT}/`))) {
    throw new Error("Review requires a safe published plan record path")
  }
  const { head, integration } = await reviewTips(worktree, planBranch, input.head)
  const bases = (head === integration && [head]) || (await mergeBases(worktree, integration, head))
  const [firstBase] = bases
  if (firstBase === undefined) {
    throw new Error("Review has no merge base")
  }
  const base = await foldSequentially(bases.slice(1), firstBase, (left, right) =>
    mergeReviewBases(worktree, left, right, planPath),
  )
  return { head, base, bases }
}

/**
 * Move a task branch's worktree onto `planTip` after preserving every commit it
 * held, including uncommitted work, under `preservedRef`. Nothing is discarded:
 * the old head stays reachable from the ref, so the restart is recoverable.
 * @returns The prior head that `preservedRef` now names.
 */
export async function restartTaskBranch(input: {
  root: string
  worktree: string
  planTip: string
  preservedRef: (prior: string) => string
  message: string
}): Promise<string> {
  const { root, worktree, planTip } = input
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, input.message)
  }
  const prior = await revParse(worktree, "HEAD")
  await gitOk(root, ["update-ref", input.preservedRef(prior), prior])
  await gitOk(worktree, ["reset", "--hard", planTip])
  return prior
}

/**
 * The task's own changes since a rejected review snapshot, measured from that
 * snapshot replayed onto the current review `base`, so integration work a later
 * merge carried in (landed dependencies, an adopted amendment) is in both sides
 * and never reads as the task's change.
 * @returns The diff, or undefined when the replay conflicts outside the plan
 * record and lockfiles, so no task-only delta exists.
 */
export async function changesSinceRejection(
  worktree: string,
  input: { base: string; rejectedHead: string; head: string; planPath: string },
): Promise<string | undefined> {
  const { base, rejectedHead, head, planPath } = input
  const { code, tree, conflicts } = await mergeTree(worktree, base, rejectedHead)
  if (code !== 0 && conflicts.some((path) => !omittedReviewPath(path, planPath))) {
    return undefined
  }
  const replayed = await commitTree(
    worktree,
    tree,
    [base, rejectedHead],
    "chore: disposable rejected review snapshot",
  )
  return await diffOmittingLockfiles(worktree, replayed, head, { omittedPaths: [planPath] })
}

/**
 * Combine ALL best ancestors, never guess a smaller diff or filter changes to the worker's touches hints.
 * The integration side is the local branch `planBranch` by its full ref, so a same-named tag never replaces it.
 */
export async function taskReviewDiff(
  worktree: string,
  input: { planBranch: string; planPath: string; head?: string },
): Promise<TaskReviewDiff> {
  const { head, base, bases } = await reviewBaseline(worktree, input)
  return {
    head,
    base,
    bases,
    diff: await diffOmittingLockfiles(worktree, base, head, { omittedPaths: [input.planPath] }),
  }
}
