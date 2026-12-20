/**
 * The local base branch following the remote one after a delivered request merged: the only code in
 * makina that moves a base branch to a commit it did not create.
 */
import { randomUUID } from "node:crypto"
import {
  forwardBase,
  gitReason,
  heldPathsReason,
  NOTHING_CHANGED,
  staleMoveReason,
  startRefusal,
} from "./baseForward.ts"
import { countOf } from "./countText.ts"
import { excerpt } from "./excerpt.ts"
import { branchLabel } from "./factoryContext.ts"
import { git, gitOk, shortOid } from "./git.ts"
import { currentBranch, isAncestor, revParse } from "./gitRepository.ts"
import { diffNameOnly } from "./gitStatus.ts"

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

/** The refusal a checkout that is not on the base branch gets, or undefined. */
async function checkoutRefusal(root: string, baseBranch: string): Promise<string | undefined> {
  const branch = await currentBranch(root)
  if (branch !== baseBranch) {
    return `the base checkout ${root} is on ${branchLabel(branch)}, not ${baseBranch}; ${NOTHING_CHANGED}`
  }
  return undefined
}

/**
 * Fast-forward the base checkout from `local`, an ancestor of the remote base, to the remote base
 * ({@link forwardBase}): the person's uncommitted changes in other files stay as they are, and a
 * move that would change a file holding one is refused.
 * @throws {Error} As {@link forwardBase}.
 */
async function fastForward(root: string, local: string, target: FollowTarget): Promise<BaseFollow> {
  const { remoteBase, baseBranch } = target
  const outcome = await forwardBase(root, { baseBranch, from: local, to: remoteBase })
  if (outcome.kind === "refused") {
    return outcome
  }
  return { kind: "forwarded", to: remoteBase }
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

/** The refusal of a move that would unstage what the index holds, or undefined. */
async function stagedRefusal(root: string, remoteBase: string): Promise<string | undefined> {
  if ((await diffNameOnly(root, ["--cached", "--no-renames"])).length === 0) {
    return undefined
  }
  return `the base checkout ${root} has staged changes, which the move to ${shortOid(remoteBase)} would unstage; commit or unstage them; ${NOTHING_CHANGED}`
}

/**
 * Move the base checkout to `remoteBase` with a reset that refuses to overwrite local changes, after
 * every commit `local` leaves behind was proven to be part of the merged request. The reset keeps
 * every uncommitted change in the files it does not change, but would unstage a staged one, so a
 * checkout whose index holds a change is refused first. The proof holds for `local` on the base
 * branch only. Only a proven stale move can be undone ({@link staleMoveReason}).
 * @throws {Error} When Git cannot read what the reset moved or cannot undo it, or left the base branch anywhere
 * but the remote base.
 */
async function provenMove(root: string, local: string, target: FollowTarget): Promise<BaseFollow> {
  const { remoteBase, baseBranch } = target
  const proven = Number(
    (await gitOk(root, ["rev-list", "--count", local, "--not", remoteBase])).trim(),
  )
  const staged = await stagedRefusal(root, remoteBase)
  if (staged !== undefined) {
    return { kind: "refused", reason: staged }
  }
  const move = { baseBranch, from: local, to: remoteBase }
  const start = await startRefusal(root, move)
  if (start !== undefined) {
    return { kind: "refused", reason: start }
  }
  const reflogAction = `reset (${randomUUID()})`
  const result = await git(root, ["reset", "--keep", remoteBase], { reflogAction })
  if (result.code !== 0) {
    const held = await heldPathsReason(root, move)
    const reason = held ?? `the move to ${shortOid(remoteBase)} was refused: ${gitReason(result)}`
    return { kind: "refused", reason: `${reason}; ${NOTHING_CHANGED}` }
  }
  const stale = await staleMoveReason(root, move, reflogAction)
  if (stale !== undefined) {
    return { kind: "refused", reason: stale }
  }
  return { kind: "moved", from: local, to: remoteBase, proven }
}

/**
 * Bring the base checkout at `root` to the remote base after a request merged, in this order: refuse a
 * checkout that is not on the base branch; nothing to do when the local base already holds
 * the remote base; a real fast-forward when it can be one; otherwise a move to the remote base, only
 * when every commit the local base has and the remote base lacks is an ancestor of the merged head (as
 * after a squash or rebase merge); else a refusal naming the first commit that was not merged. Either
 * move stands only from the commit so judged, on the base branch ({@link staleMoveReason}). The
 * person's uncommitted changes are never judged: they stay as they are through either move, which
 * Git refuses whole when it would change a file holding one, and a staged change refuses the proven
 * move. A refusal changes nothing. Git runs without hooks.
 * @throws {Error} When Git fails, or a move left the base branch anywhere but the remote base.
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
export { followRemoteBase, provenMove }
