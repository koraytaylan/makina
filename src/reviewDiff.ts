import { basename } from "node:path"
import { executionPath } from "./executionContract.ts"
import {
  branchHead,
  diffOmittingLockfiles,
  exitFailure,
  git,
  gitOk,
  LOCKFILES,
  NO_MERGE_BASE_EXIT_CODE,
  OBJECT_ID_PATTERN,
  revParse,
} from "./git.ts"
import { PLAN_RECORDS_ROOT } from "./planPaths.ts"
import { foldSequentially } from "./sequential.ts"

/** A pinned, complete implementation diff; protected plan records are independently restored and verified. */
export interface TaskReviewDiff {
  head: string
  base: string
  bases: string[]
  diff: string
}

/**
 * Combine ALL best ancestors, never guess a smaller diff or filter changes to the worker's touches hints.
 * The integration side is the local branch `planBranch` by its full ref, so a same-named tag never replaces it.
 */
export async function taskReviewDiff(
  worktree: string,
  input: { planBranch: string; planPath: string; head?: string },
): Promise<TaskReviewDiff> {
  const { planBranch, planPath } = input
  if (!(executionPath(planPath) && planPath.startsWith(`${PLAN_RECORDS_ROOT}/`)))
    throw new Error("Review requires a safe published plan record path")
  const head = await revParse(worktree, input.head ?? "HEAD")
  const integration = await branchHead(worktree, planBranch)
  const bases = await mergeBases(worktree, integration, head)
  const base = await foldSequentially(bases.slice(1), bases[0]!, (left, right) =>
    mergeReviewBases(worktree, left, right, planPath),
  )
  return { head, base, bases, diff: await diffOmittingLockfiles(worktree, base, head, [planPath]) }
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
  if (result.code === 0 && bases.length) return bases
  const disjoint =
    result.code === 0 ||
    (result.code === NO_MERGE_BASE_EXIT_CODE && !bases.length && !result.stderr.trim())
  if (disjoint) throw new Error("Review has no common implementation ancestry")
  throw exitFailure(args, worktree, result)
}

/** Git writes disposable objects only: no refs, index, checkout or saved run is moved. */
async function mergeReviewBases(
  worktree: string,
  left: string,
  right: string,
  planPath: string,
): Promise<string> {
  const result = await git(worktree, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "-z",
    left,
    right,
  ])
  const [tree, ...parts] = result.stdout.split("\0")
  const end = parts.indexOf("")
  const conflicts = parts.slice(0, end === -1 ? parts.length : end)
  if (
    result.code !== 0 &&
    (result.code !== 1 ||
      !conflicts.length ||
      conflicts.some((path) => !omittedReviewPath(path, planPath)))
  ) {
    throw new Error(
      `Cannot construct an unambiguous review baseline from inherited changes: ${conflicts.join(", ") || result.stderr.trim()}`,
    )
  }
  if (!(tree && OBJECT_ID_PATTERN.test(tree)))
    throw new Error("Git returned an invalid virtual review tree")
  return (
    await gitOk(worktree, [
      "commit-tree",
      tree,
      "-p",
      left,
      "-p",
      right,
      "-m",
      "chore: disposable virtual review base",
    ])
  ).trim()
}

function omittedReviewPath(path: string, planPath: string): boolean {
  return path === planPath || path.startsWith(`${planPath}/`) || LOCKFILES.includes(basename(path))
}
