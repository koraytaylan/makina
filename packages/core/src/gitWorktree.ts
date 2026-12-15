import { rm } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { doublingBackoffMs } from "./backoff.ts"
import { errorMessage } from "./errorMessage.ts"
import { executionEnvironment, removeBuildDirectory } from "./execution.ts"
import { gitOk } from "./git.ts"
import { noop } from "./noop.ts"
import { createSerializer, forEachSequentially, REPEAT, repeatSequentially } from "./sequential.ts"

const worktreeQueue = createSerializer()

/**
 * Separates records of a `git worktree list --porcelain -z` stream: each field
 * ends in a NUL and each record in one more, and fields are never empty.
 */
const WORKTREE_RECORD_SEPARATOR = "\0\0"

const WORKTREE_FIELD_SEPARATOR = "\0"

const WORKTREE_PATH_PREFIX = "worktree "

const WORKTREE_BRANCH_PREFIX = "branch "

/** The attribute git sets, optionally with a reason, on a registration whose checkout is gone. */
const WORKTREE_PRUNABLE_FIELD = "prunable"

/** One registered checkout of a porcelain worktree listing. */
interface WorktreeRecord {
  /** The path exactly as Git registered it. */
  path: string
  /** Full ref name of the checked-out branch; absent when detached or bare. */
  branch?: string
  /** Whether Git reports the registration prunable, so any prune may remove it. */
  prunable: boolean
}

/**
 * What a listing dies on when it reads a registration another checkout's `worktree add` or `remove` has
 * half written; {@link serializedWorktree} orders those two with each other, never with a reader, and
 * no queue reaches another process.
 */
const HALF_WRITTEN_REGISTRATION = /failed to read .*\/worktrees\/[^/]+\/commondir/u
/** Readings of a half-written registration before it counts as broken, about 300 ms of backoff. */
const WORKTREE_LISTING_ATTEMPTS = 6
const WORKTREE_LISTING_BACKOFF_MS = 10

/** The NUL-separated porcelain worktree listing of the repository containing `cwd`. */
function listWorktrees(cwd: string): Promise<string> {
  return repeatSequentially(async (attempt) => {
    try {
      return await gitOk(cwd, ["worktree", "list", "--porcelain", "-z"])
    } catch (error) {
      const retries = attempt + 1 < WORKTREE_LISTING_ATTEMPTS
      if (!(retries && HALF_WRITTEN_REGISTRATION.test(errorMessage(error)))) {
        throw error
      }
      await delay(doublingBackoffMs(WORKTREE_LISTING_BACKOFF_MS, attempt + 1))
      return REPEAT
    }
  })
}

/** Parse one raw record of a {@link listWorktrees} stream; undefined when it names no worktree. */
function parseWorktreeRecord(record: string): WorktreeRecord | undefined {
  let parsed: WorktreeRecord | undefined
  for (const field of record.split(WORKTREE_FIELD_SEPARATOR)) {
    if (field.startsWith(WORKTREE_PATH_PREFIX)) {
      parsed = { path: field.slice(WORKTREE_PATH_PREFIX.length), prunable: false }
    } else if (parsed && field.startsWith(WORKTREE_BRANCH_PREFIX)) {
      parsed.branch = field.slice(WORKTREE_BRANCH_PREFIX.length)
    } else if (
      parsed &&
      (field === WORKTREE_PRUNABLE_FIELD || field.startsWith(`${WORKTREE_PRUNABLE_FIELD} `))
    ) {
      parsed.prunable = true
    }
  }
  return parsed
}

/** Every worktree record of a {@link listWorktrees} stream, in listing order. */
function parseWorktreeListing(listing: string): WorktreeRecord[] {
  return listing.split(WORKTREE_RECORD_SEPARATOR).flatMap((record) => {
    const parsed = parseWorktreeRecord(record)
    if (parsed) {
      return [parsed]
    }
    return []
  })
}

/**
 * Git worktree metadata is shared by every checkout of a repository: run each
 * registration or removal in series with all others in this process, so
 * factory, review, lifecycle and approval checkouts never race on it. A failed
 * step never blocks the queue.
 */
function serializedWorktree<T>(work: () => Promise<T>): Promise<T> {
  return worktreeQueue(work)
}

/** One named, independently failing cleanup step. */
type CleanupStep = [string, () => Promise<unknown>]

/** Report one failed disposable-checkout cleanup step; cleanup never throws. */
type CleanupFailure = (step: string, error: unknown) => void

/** Where a disposable checkout lives and how its cleanup failures are reported. */
interface DisposableWorktree {
  /** Commit-ish to check out detached. */
  ref: string
  /** Unique path for the checkout; it is deleted on every exit. */
  directory: string
  /** Receives each failed cleanup step; cleanup itself never throws. */
  onCleanupFailure?: CleanupFailure
}

/**
 * Run `work` in a detached, host-owned disposable checkout. No checkout hook
 * runs, so none can provision dependencies and hide a missing approved setup
 * route. Registration and the cleanup run through
 * {@link serializedWorktree}; cleanup force-removes the worktree, deletes the
 * directory and prunes registration on every exit, including a failed add that
 * left a partial checkout or registration, and a failed step never replaces
 * the work's outcome.
 */
async function withDisposableWorktree<T>(
  root: string,
  checkout: DisposableWorktree,
  work: (directory: string) => Promise<T>,
): Promise<T> {
  const { ref, directory, onCleanupFailure = noop } = checkout
  let attached = false
  try {
    await serializedWorktree(() => gitOk(root, ["worktree", "add", "--detach", directory, ref]))
    attached = true
    return await work(directory)
  } finally {
    await serializedWorktree(() => disposeWorktree(root, { directory, attached }, onCleanupFailure))
  }
}

/**
 * Remove an attached checkout, then delete the directory and prune in every
 * case: pruning drops the registration a failed add may have left behind once
 * its directory is gone.
 */
async function disposeWorktree(
  root: string,
  checkout: { directory: string; attached: boolean },
  onCleanupFailure: CleanupFailure,
): Promise<void> {
  const { directory, attached } = checkout
  let needsPrune = !attached
  if (attached) {
    await gitOk(root, ["worktree", "remove", "--force", directory]).catch((error: unknown) => {
      needsPrune = true
      onCleanupFailure("remove worktree", error)
    })
  }
  const steps: CleanupStep[] = [
    ["delete checkout", () => rm(directory, { recursive: true, force: true })],
  ]
  if (needsPrune) {
    steps.push(["prune worktrees", () => gitOk(root, ["worktree", "prune"])])
  }
  await runCleanupSteps(steps, onCleanupFailure)
}

/**
 * Run cleanup steps in order, each after the previous one settled; a failed
 * step is reported to `onCleanupFailure` and never thrown, so it neither skips
 * the next step nor replaces the work's outcome.
 */
async function runCleanupSteps(
  steps: readonly CleanupStep[],
  onCleanupFailure: CleanupFailure,
): Promise<void> {
  await forEachSequentially(steps, async ([step, run]) => {
    await run().catch((error: unknown) => onCleanupFailure(step, error))
  })
}

/** A disposable checkout placed in its own fresh execution scratch directory. */
interface DisposableScratchCheckout {
  /** Commit-ish to check out detached. */
  ref: string
  /** Checkout directory name inside the fresh scratch directory. */
  name: string
  /** Receives each failed cleanup step; cleanup itself never throws. */
  onCleanupFailure?: CleanupFailure
}

/**
 * Run `work` in a {@link withDisposableWorktree} checkout of `ref` placed in a
 * fresh execution scratch directory of `root`. Beyond the worktree's own
 * cleanup, every exit deletes the scratch directory and the checkout's unique
 * build output, which can never be resumed or reused; each failed step is
 * reported and never replaces the work's outcome.
 */
async function withDisposableScratchCheckout<T>(
  root: string,
  checkout: DisposableScratchCheckout,
  work: (directory: string) => Promise<T>,
): Promise<T> {
  const { ref, name, onCleanupFailure = noop } = checkout
  const environment = await executionEnvironment(root)
  const directory = join(environment.scratch, name)
  try {
    return await withDisposableWorktree(root, { ref, directory, onCleanupFailure }, work)
  } finally {
    await runCleanupSteps(
      [
        ["delete scratch", environment.dispose],
        ["delete build output", () => removeBuildDirectory(directory)],
      ],
      onCleanupFailure,
    )
  }
}

export type { CleanupFailure, CleanupStep }
export {
  listWorktrees,
  parseWorktreeListing,
  parseWorktreeRecord,
  runCleanupSteps,
  serializedWorktree,
  WORKTREE_RECORD_SEPARATOR,
  withDisposableScratchCheckout,
  withDisposableWorktree,
}
