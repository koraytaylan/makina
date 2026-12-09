/**
 * The local base branch following the remote one after a delivered request merged: the only code in
 * makina that moves a base branch to a commit it did not create.
 */
import { countOf } from "./countText.ts"
import { excerpt } from "./excerpt.ts"
import { branchLabel } from "./factoryContext.ts"
import { git, gitOk, shortOid } from "./git.ts"
import { currentBranch, isAncestor, revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"

/** Bound on a commit subject or Git message quoted in a refusal. */
const MAX_QUOTED_CHARACTERS = 200

/** What following the remote base did to the base checkout. */
type BaseFollow =
  /** The local base already holds the remote base: nothing moved. */
  | { kind: "current" }
  /** The local base was an ancestor of the remote base and was fast-forwarded to it. */
  | { kind: "forwarded"; to: string }
  /** The local base was moved to the remote base after its `proven` own commits were proven merged. */
  | { kind: "moved"; from: string; to: string; proven: number }
  /** Nothing changed, for `reason`. */
  | { kind: "refused"; reason: string }

/** The commits a follow judges, each already in the object store. */
interface FollowTarget {
  readonly baseBranch: string
  /** The remote base branch's commit. */
  readonly remoteBase: string
  /** The merged request's head, every commit of which was merged. */
  readonly mergedHead: string
}

/** What every refusal adds: the person learns that the base checkout is as it was. */
const NOTHING_CHANGED = "nothing changed"

/** The refusal a checkout that is not on the base branch or not clean gets, or undefined. */
async function checkoutRefusal(root: string, baseBranch: string): Promise<string | undefined> {
  const branch = await currentBranch(root)
  if (branch !== baseBranch) {
    return `the base checkout ${root} is on ${branchLabel(branch)}, not ${baseBranch}; ${NOTHING_CHANGED}`
  }
  if (!(await statusClean(root))) {
    return `the base checkout ${root} has uncommitted changes; ${NOTHING_CHANGED}`
  }
  return undefined
}

/** Git's own bounded reason for a refused move. */
function gitReason(result: { stdout: string; stderr: string; code: number }): string {
  const reason = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
  return excerpt(reason, MAX_QUOTED_CHARACTERS)
}

/**
 * The refusal of a move that did not start at `local` on the base branch, after undoing it, or
 * undefined when the move stands. What was judged holds for `local` on the base branch only, and a
 * person may have committed or switched branches since: Git's `ORIG_HEAD`, which a merge and a
 * reset both set to the commit they ran on, even when they move nothing, and the current branch
 * show where the move started, and a reset that keeps local changes puts the checkout back there.
 * @throws {Error} When Git cannot read what was moved or cannot undo it.
 */
async function staleMoveRefusal(
  root: string,
  local: string,
  baseBranch: string,
): Promise<BaseFollow | undefined> {
  const moved = await revParse(root, "ORIG_HEAD")
  const branch = await currentBranch(root)
  if (moved === local && branch === baseBranch) {
    return undefined
  }
  await gitOk(root, ["reset", "--keep", moved])
  return {
    kind: "refused",
    reason: `the base checkout ${root} was at ${shortOid(moved)} on ${branchLabel(branch)} when it was moved, not at the ${shortOid(local)} of ${baseBranch} whose commits were proven, so the move was undone; ${NOTHING_CHANGED}`,
  }
}

/**
 * Fast-forward the base checkout from `local`, an ancestor of the remote base, to the remote base;
 * Git refuses by itself anything that is not a fast-forward. One that started at any other commit
 * or on any other branch is undone and refused ({@link staleMoveRefusal}), so no branch but the
 * base is ever forwarded.
 * @throws {Error} When Git cannot read what the merge moved or cannot undo it.
 */
async function fastForward(root: string, local: string, target: FollowTarget): Promise<BaseFollow> {
  const { remoteBase, baseBranch } = target
  const result = await git(root, ["merge", "--ff-only", "--no-stat", remoteBase])
  if (result.code !== 0) {
    return {
      kind: "refused",
      reason: `the fast-forward to ${shortOid(remoteBase)} was refused: ${gitReason(result)}; ${NOTHING_CHANGED}`,
    }
  }
  const stale = await staleMoveRefusal(root, local, baseBranch)
  return stale ?? provenAt(root, remoteBase, { kind: "forwarded", to: remoteBase })
}

/**
 * `outcome` once the checkout's HEAD is proven to be `expected`.
 * @throws {Error} Naming both commits when the move left HEAD anywhere else.
 */
async function provenAt(root: string, expected: string, outcome: BaseFollow): Promise<BaseFollow> {
  const head = await revParse(root, "HEAD")
  if (head !== expected) {
    throw new Error(
      `the base checkout ${root} is at ${shortOid(head)} after its move to ${shortOid(expected)}`,
    )
  }
  return outcome
}

/** The commits `local` holds that neither `remoteBase` nor `mergedHead` reaches, oldest first. */
async function unmergedCommits(
  root: string,
  local: string,
  target: FollowTarget,
): Promise<string[]> {
  const listing = await gitOk(root, [
    "rev-list",
    "--reverse",
    "--topo-order",
    local,
    "--not",
    target.remoteBase,
    target.mergedHead,
  ])
  return listing.split("\n").filter(Boolean)
}

/** The refusal naming how many local commits were not merged and the first of them. */
async function unmergedRefusal(
  root: string,
  baseBranch: string,
  unmerged: string[],
): Promise<BaseFollow> {
  const [first = ""] = unmerged
  const subject = excerpt(
    (await gitOk(root, ["log", "-1", "--format=%s", first])).trim(),
    MAX_QUOTED_CHARACTERS,
  )
  return {
    kind: "refused",
    reason: `${baseBranch} has ${countOf(unmerged.length, "local commit")} that the merged request does not hold, the first ${shortOid(first)} "${subject}"; ${NOTHING_CHANGED}: bring ${baseBranch} up to date with the remote yourself, then look again`,
  }
}

/**
 * Move the base checkout to `remoteBase` with a reset that refuses to overwrite local changes, after
 * every commit `local` leaves behind was proven to be part of the merged request. The proof holds for
 * `local` on the base branch only: a reset that moved the checkout from any other commit or branch
 * is undone and refused ({@link staleMoveRefusal}).
 * @throws {Error} When Git cannot read what the reset moved or cannot undo it.
 */
async function provenMove(root: string, local: string, target: FollowTarget): Promise<BaseFollow> {
  const { remoteBase, baseBranch } = target
  const proven = Number(
    (await gitOk(root, ["rev-list", "--count", local, "--not", remoteBase])).trim(),
  )
  const result = await git(root, ["reset", "--keep", remoteBase])
  if (result.code !== 0) {
    return {
      kind: "refused",
      reason: `the move to ${shortOid(remoteBase)} was refused: ${gitReason(result)}; ${NOTHING_CHANGED}`,
    }
  }
  const stale = await staleMoveRefusal(root, local, baseBranch)
  return stale ?? provenAt(root, remoteBase, { kind: "moved", from: local, to: remoteBase, proven })
}

/**
 * Bring the base checkout at `root` to the remote base after a request merged, in this order: refuse a
 * checkout that is not on the base branch or not clean; nothing to do when the local base already holds
 * the remote base; a real fast-forward when it can be one; otherwise a move to the remote base, only
 * when every commit the local base has and the remote base lacks is an ancestor of the merged head (as
 * after a squash or rebase merge); else a refusal naming the first commit that was not merged. Either
 * move stands only from the commit so judged, on the base branch ({@link staleMoveRefusal}). A
 * refusal changes nothing. Git runs without hooks.
 * @throws {Error} When Git fails, or a move left HEAD anywhere but the remote base.
 */
async function followRemoteBase(root: string, target: FollowTarget): Promise<BaseFollow> {
  const refusal = await checkoutRefusal(root, target.baseBranch)
  if (refusal !== undefined) {
    return { kind: "refused", reason: refusal }
  }
  const local = await revParse(root, "HEAD")
  if (await isAncestor(root, target.remoteBase, local)) {
    return { kind: "current" }
  }
  if (await isAncestor(root, local, target.remoteBase)) {
    return fastForward(root, local, target)
  }
  const unmerged = await unmergedCommits(root, local, target)
  if (unmerged.length > 0) {
    return unmergedRefusal(root, target.baseBranch, unmerged)
  }
  return provenMove(root, local, target)
}

export type { BaseFollow, FollowTarget }
export { fastForward, followRemoteBase, provenMove }
