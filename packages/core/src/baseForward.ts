/**
 * The one fast-forward of a person's base checkout to a commit the host built or proved in a checkout
 * of its own. The uncommitted changes in that checkout are the person's: Git carries them across the
 * move, staged or not, or refuses the move whole, and a refused move changes nothing.
 */
import { namedPaths } from "./baseCheckout.ts"
import { countOf } from "./countText.ts"
import { excerpt } from "./excerpt.ts"
import { branchLabel } from "./factoryContext.ts"
import { git, gitOk, shortOid } from "./git.ts"
import { BRANCH_REF_PREFIX, currentBranch, isAncestor, revParse } from "./gitRepository.ts"
import { diffNameOnly, uncommittedPaths } from "./gitStatus.ts"

/** Bound on a Git message quoted in a refusal. */
const MAX_QUOTED_CHARACTERS = 200

/** What every refusal adds: the person learns that the base checkout is as it was. */
const NOTHING_CHANGED = "nothing changed"

/** Output printed by a real `git merge --ff-only` that moved HEAD (never by an up-to-date no-op). */
const FAST_FORWARD_RANGE = /[0-9a-f]{4,}\.\.[0-9a-f]{4,}/u

/** What a fast-forward of the base checkout did. */
type BaseForward =
  /** The base branch and its checkout are at `to`; every uncommitted change is as it was. */
  | { kind: "forwarded"; to: string }
  /** Nothing changed, for `reason`. */
  | { kind: "refused"; reason: string }

/** One fast-forward: the base branch, the commit it must be at and the commit it is moved to. */
interface ForwardTarget {
  readonly baseBranch: string
  /** The commit the judgement of `to` holds for: the base branch's head when it was read. */
  readonly from: string
  /** A descendant of `from`, already in the object store. */
  readonly to: string
}

/** Git's own bounded reason for a refused move. */
function gitReason(result: { stdout: string; stderr: string; code: number }): string {
  const reason = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
  return excerpt(reason, MAX_QUOTED_CHARACTERS)
}

/**
 * Why Git refused a move from `from` to `to`, in the person's terms when the cause is theirs to
 * remove: the files the move changes that hold an uncommitted change, staged, unstaged or untracked.
 * Undefined when no such file exists, so the caller quotes Git's own reason.
 */
async function heldPathsReason(root: string, target: ForwardTarget): Promise<string | undefined> {
  const changed = new Set(await diffNameOnly(root, ["--no-renames", target.from, target.to]))
  const held = (await uncommittedPaths(root)).filter((path) => changed.has(path))
  if (held.length === 0) {
    return undefined
  }
  return `the base checkout ${root} has uncommitted changes in ${countOf(held.length, "file")} that the move to ${shortOid(target.to)} changes (${namedPaths(held)}); commit, stash or move them, then run the command again`
}

/**
 * Why Git refused the fast-forward: the files the person holds that the move changes when `to`
 * descends from `from`, since only then is the move's change set `from`'s to `to`'s; else Git's own
 * reason.
 */
async function refusedReason(
  root: string,
  target: ForwardTarget,
  result: { stdout: string; stderr: string; code: number },
): Promise<string> {
  if (await isAncestor(root, target.from, target.to)) {
    const held = await heldPathsReason(root, target)
    if (held !== undefined) {
      return held
    }
  }
  return `the fast-forward to ${shortOid(target.to)} was refused: ${gitReason(result)}`
}

/**
 * The reason a move that did not start at `from` on the base branch is refused, after undoing it, or
 * undefined when the move stands. What was judged holds for `from` on the base branch only, and a
 * person may have committed or switched branches since: Git's `ORIG_HEAD`, which a merge and a
 * reset both set to the commit they ran on, even when they move nothing, and the current branch
 * show where the move started, and a reset that keeps local changes puts the checkout back there.
 * That reset keeps every uncommitted change but leaves a staged one unstaged.
 * @throws {Error} When Git cannot read what was moved or cannot undo it.
 */
async function staleMoveReason(
  root: string,
  from: string,
  baseBranch: string,
): Promise<string | undefined> {
  const moved = await revParse(root, "ORIG_HEAD")
  const branch = await currentBranch(root)
  if (moved === from && branch === baseBranch) {
    return undefined
  }
  // Inverse 2-way merge + soft reset restores HEAD and moved paths while preserving unrelated staged changes.
  await gitOk(root, ["read-tree", "-m", "-u", "HEAD", moved])
  await gitOk(root, ["reset", "--soft", moved])
  return `the base checkout ${root} was at ${shortOid(moved)} on ${branchLabel(branch)} when it was moved, not at the ${shortOid(from)} of ${baseBranch} that was judged, so the move was undone; ${NOTHING_CHANGED}`
}

/** The refusal of a checkout that is not on the base branch at `from`, or undefined. */
async function startRefusal(root: string, target: ForwardTarget): Promise<string | undefined> {
  const { baseBranch, from } = target
  const branch = await currentBranch(root)
  if (branch !== baseBranch) {
    return `the base checkout ${root} is on ${branchLabel(branch)}, not ${baseBranch}; ${NOTHING_CHANGED}`
  }
  const head = await revParse(root, "HEAD")
  if (head !== from) {
    return `${baseBranch} moved from ${shortOid(from)} to ${shortOid(head)} in the base checkout ${root}; ${NOTHING_CHANGED}`
  }
  return undefined
}

/**
 * Fast-forward the base checkout at `root` from `target.from` to `target.to`, and nothing else: Git
 * refuses anything that is not a fast-forward, and a move that would overwrite an uncommitted
 * change, even one Git ignores. Changes in other files, staged ones and untracked files
 * included, stay exactly as they are. A move that started at any other commit or on any other branch
 * is undone and refused ({@link staleMoveReason}), so no branch but the base is ever forwarded. Git
 * runs without hooks.
 * @returns What happened; a refusal changed nothing and says why.
 * @throws {Error} When Git cannot read what the merge moved, cannot undo a stale move, or left the
 * base branch anywhere but `target.to`.
 */
async function forwardBase(root: string, target: ForwardTarget): Promise<BaseForward> {
  const { baseBranch, from, to } = target
  const start = await startRefusal(root, target)
  if (start !== undefined) {
    return { kind: "refused", reason: start }
  }
  if (from === to) {
    return { kind: "forwarded", to }
  }
  const result = await git(root, ["merge", "--ff-only", "--no-overwrite-ignore", "--no-stat", to])
  if (result.code !== 0) {
    const reason = await refusedReason(root, target, result)
    return { kind: "refused", reason: `${reason}; ${NOTHING_CHANGED}` }
  }
  if (!FAST_FORWARD_RANGE.test(result.stdout)) {
    const concurrent = await startRefusal(root, target)
    if (concurrent !== undefined) {
      return { kind: "refused", reason: concurrent }
    }
    const headNow = await revParse(root, "HEAD")
    return {
      kind: "refused",
      reason: `${baseBranch} was already at ${shortOid(headNow)} instead of moving from ${shortOid(from)}; ${NOTHING_CHANGED}`,
    }
  }
  const stale = await staleMoveReason(root, from, baseBranch)
  if (stale !== undefined) {
    return { kind: "refused", reason: stale }
  }
  const head = await revParse(root, `${BRANCH_REF_PREFIX}${baseBranch}`)
  if (head !== to) {
    throw new Error(
      `the base checkout ${root} has ${baseBranch} at ${shortOid(head)} after its move to ${shortOid(to)}`,
    )
  }
  return { kind: "forwarded", to }
}

export type { BaseForward, ForwardTarget }
export { forwardBase, gitReason, heldPathsReason, NOTHING_CHANGED, staleMoveReason }
