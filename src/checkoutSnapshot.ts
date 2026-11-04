import { createHash, type Hash } from "node:crypto"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { currentBranch, git, gitOk, revParse, statusClean, tryRepositoryRoot } from "./git.ts"
import { forEachSequentially } from "./sequential.ts"
import { sharedControlDigest } from "./sharedGitState.ts"
import { frameRecord, type SnapshotEntry, snapshotEntry } from "./snapshotEntries.ts"

/**
 * Porcelain diff invocation for snapshots: binary output with no colour,
 * external diff driver or textconv filter. These flags disable only those
 * configured programs; comparing the working tree still applies
 * `.gitattributes` clean filters (`filter.<driver>.clean` runs a program) and
 * eol/autocrlf normalization, so this is not by itself a byte-exact proof.
 */
const SNAPSHOT_DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--binary"]

const MAX_NESTED_REPOSITORY_DEPTH = 8
/**
 * Every dirty byte relative to HEAD: untracked-inclusive status, the working
 * tree against HEAD and the index against HEAD. Callers frame each stream so
 * staged and unstaged state cannot collide.
 */
const DIRTY_STREAMS = [
  ["status", "--porcelain", "--untracked-files=all", "-z"],
  [...SNAPSHOT_DIFF, "HEAD"],
  [...SNAPSHOT_DIFF, "--cached", "HEAD"],
]
const SNAPSHOT_STREAMS = [
  ["branch", "--show-current"],
  [...SNAPSHOT_DIFF, "HEAD"],
  [...SNAPSHOT_DIFF, "--cached"],
  [...SNAPSHOT_DIFF],
  ["status", "--porcelain", "-z"],
]
// A repository without commits still has an index and working tree to protect.
const UNBORN_STREAMS = [
  ["branch", "--show-current"],
  [...SNAPSHOT_DIFF, "--cached"],
  [...SNAPSHOT_DIFF],
  ["status", "--porcelain", "-z"],
]

/**
 * Fingerprint HEAD, branch, staged, unstaged and untracked state, including
 * untracked nested repositories; ignored dependency/build output is
 * intentionally excluded. Every stream and entry is length-framed.
 */
async function checkoutSnapshot(directory: string): Promise<string> {
  const hash = createHash("sha256")
  await snapshotRepository(hash, directory, 0)
  return hash.digest("hex")
}

/**
 * Feed the same length-framed records as {@link checkoutSnapshot} directly into
 * a caller's running hash, so a composite fingerprint need not frame a nested
 * digest. The records are self-delimiting: their count follows from the first
 * record and from each entry's kind.
 * @throws When the checkout has no HEAD commit or a nested repository is refused.
 */
function frameRepository(hash: Hash, directory: string): Promise<void> {
  return snapshotRepository(hash, directory, 0)
}

async function snapshotRepository(hash: Hash, directory: string, depth: number): Promise<void> {
  const head = await git(directory, ["rev-parse", "--verify", "--quiet", "HEAD"])
  if (head.code !== 0 && depth === 0) {
    throw new Error(`checkout has no HEAD commit: ${directory}`)
  }
  const born = head.code === 0
  let choice: string[][]
  if (born) {
    choice = SNAPSHOT_STREAMS
  } else {
    choice = UNBORN_STREAMS
  }
  const streams = await Promise.all(choice.map((args) => gitOk(directory, args)))
  let headOutput = "unborn"
  if (born) {
    headOutput = head.stdout
  }
  for (const output of [headOutput, ...streams]) {
    frameRecord(hash, output)
  }
  // A nested repository's records follow its own entry's record.
  await frameUntrackedEntries(hash, directory, async (path, entry) => {
    if (entry.kind === "directory") {
      await snapshotNested(hash, join(directory, path), depth + 1)
    }
  })
}

/** Called for one untracked entry after it is framed; a throw aborts the fingerprint. */
type UntrackedEntryVisitor = (path: string, entry: SnapshotEntry) => Promise<void> | void

/**
 * Frame the count of `directory`'s untracked, non-ignored paths and then each path's
 * entry record in sorted order, exactly as {@link checkoutSnapshot} records them at the
 * top level. `visit` sees each entry after its record is framed and may throw to
 * refuse it, which aborts the fingerprint.
 */
async function frameUntrackedEntries(
  hash: Hash,
  directory: string,
  visit: UntrackedEntryVisitor,
): Promise<void> {
  const paths = (await gitOk(directory, ["ls-files", "--others", "--exclude-standard", "-z"]))
    .split("\0")
    .filter(Boolean)
    .sort()
  frameRecord(hash, String(paths.length))
  // Entries feed one running hash, so they are recorded strictly in sorted order.
  await forEachSequentially(paths, async (path) => {
    // Never follows links or blocks on a FIFO, and streams file bytes with bounded memory.
    const entry = await snapshotEntry(directory, path)
    frameRecord(hash, JSON.stringify(entry))
    await visit(path, entry)
  })
}

/** Git lists an untracked nested repository as `dir/`; fold in its full state, not just its name. */
async function snapshotNested(hash: Hash, directory: string, depth: number): Promise<void> {
  if (depth > MAX_NESTED_REPOSITORY_DEPTH) {
    throw new Error(`untracked repositories nest deeper than ${MAX_NESTED_REPOSITORY_DEPTH} levels`)
  }
  const top = await tryRepositoryRoot(directory)
  let choice2: Promise<string> | undefined
  if (top === undefined) {
    choice2 = undefined
  } else {
    choice2 = realpath(top)
  }
  const [own, listed] = await Promise.all([choice2, realpath(directory)])
  if (own !== listed) {
    throw new Error(`untracked directory is not a nested repository: ${directory}`)
  }
  await snapshotRepository(hash, directory, depth)
}

/** Host-observed checkout identity that a read-only role or a gate sweep must leave untouched. */
interface CheckoutState {
  head: string
  /** The checked-out branch, or empty when HEAD is detached. */
  branch: string
  clean: boolean
  snapshot: string
}

/** Read a checkout's HEAD, branch, cleanliness and content snapshot, one after another. */
async function checkoutState(worktree: string): Promise<CheckoutState> {
  const head = await revParse(worktree, "HEAD")
  const branch = await currentBranch(worktree)
  const clean = await statusClean(worktree)
  const snapshot = await checkoutSnapshot(worktree)
  return { head, branch, clean, snapshot }
}

/** Whether two reads name the same HEAD, branch and checkout content. */
function sameCheckout(left: CheckoutState, right: CheckoutState): boolean {
  return (
    left.head === right.head && left.branch === right.branch && left.snapshot === right.snapshot
  )
}

/**
 * Return a formerly clean checkout to its recorded branch (or, only when
 * `allowDetached`, its detached commit), discarding tracked and non-ignored
 * untracked changes while ignored dependency and build output survives.
 * A checkout that was dirty in `before` is never touched.
 * @returns True only when a fresh read is verified identical to `before`;
 *   false for a dirty `before`, a detached checkout that may not be restored,
 *   or any failure.
 */
async function restoreCheckout(
  worktree: string,
  before: CheckoutState,
  options: { allowDetached: boolean },
): Promise<boolean> {
  // A checkout that was dirty in `before` holds work this restore must never discard.
  if (!(before.clean && (before.branch || options.allowDetached))) {
    return false
  }
  try {
    await forceRestore(worktree, before.branch, before.head)
    return sameCheckout(before, await checkoutState(worktree))
  } catch {
    return false
  }
}

/**
 * Force `worktree` onto `branch` (detached when empty) at `head`, discarding
 * tracked and non-ignored untracked changes. Callers verify the result.
 * @throws {Error} When any Git step fails.
 */
async function forceRestore(worktree: string, branch: string, head: string): Promise<void> {
  let choice4: string[]
  if (branch) {
    choice4 = ["checkout", "--force", branch]
  } else {
    choice4 = ["checkout", "--force", "--detach", head]
  }
  await gitOk(worktree, choice4)
  await gitOk(worktree, ["reset", "--hard", head])
  // Without -x, ignored dependency and build output survives.
  await gitOk(worktree, ["clean", "-fd"])
}

export type { CheckoutState }
export {
  checkoutSnapshot,
  checkoutState,
  DIRTY_STREAMS,
  forceRestore,
  frameRecord,
  frameRepository,
  frameUntrackedEntries,
  restoreCheckout,
  SNAPSHOT_DIFF,
  sameCheckout,
  sharedControlDigest,
  snapshotEntry,
}
