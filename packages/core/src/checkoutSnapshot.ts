import { createHash, type Hash, randomUUID } from "node:crypto"
import { rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { compareCodeUnits } from "./compare.ts"
import { gitOk, gitStatusWithIndex, stageAll } from "./git.ts"
import { gitlinkPaths } from "./gitHostArguments.ts"
import { exitFailure } from "./gitProcess.ts"
import { MAKINA_DIR, statusClean, trackedWorktreePaths } from "./gitStatus.ts"
import { journalTiming } from "./journal.ts"
import { inPathTree } from "./planPaths.ts"
import { recordRunWork } from "./runTiming.ts"
import { mapBounded } from "./sequential.ts"
import {
  checkoutEntryReader,
  type EntryVisitor,
  frameMeasuredEntries,
  frameRecord,
  frameTree,
  type HashSink,
  SNAPSHOT_HASH_CONCURRENCY,
} from "./snapshotEntries.ts"

/**
 * Porcelain diff invocation for snapshots: binary output with no colour,
 * external diff driver or textconv filter. These flags disable only those
 * configured programs; comparing the working tree still applies
 * `.gitattributes` clean filters (`filter.<driver>.clean` runs a program) and
 * eol/autocrlf normalization, so this is not by itself a byte-exact proof.
 */
const SNAPSHOT_DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--binary"]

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
/**
 * One Git process's view of a checkout: HEAD, branch and every change but the uncommitted content of a
 * repository checked out inside it, which Git would enter to read (WITHOUT_SUBMODULE_CONTENT in
 * gitHostArguments.ts) and a snapshot reads as plain files instead. No `status.*` setting narrows it.
 */
const SNAPSHOT_SUMMARY = [
  "status",
  "--porcelain=v2",
  "--branch",
  "--no-ahead-behind",
  "-z",
  "--untracked-files=all",
  "--no-renames",
]
const SUMMARY_HEADER_PREFIX = "# "
const SUMMARY_HEAD_PREFIX = "# branch.oid "
const SUMMARY_BRANCH_PREFIX = "# branch.head "
const SUMMARY_DETACHED = /^\(detached\)$/u
const UNBORN_SUMMARY = `${SUMMARY_HEAD_PREFIX}(initial)`
const UNTRACKED_SUMMARY_PREFIX = "? "
/**
 * Fingerprint HEAD, branch, staged, unstaged and untracked state; ignored dependency/build output is
 * intentionally excluded. A repository inside the checkout, untracked or at a path where the index
 * records one, is read as plain files, its own Git directory included and nothing in it left out as
 * ignored: Git is never run in it, since it would run under configuration that repository holds. Every
 * stream and entry is length-framed.
 */
async function checkoutSnapshot(
  directory: string,
  signal?: AbortSignal,
  stage = "checkout",
): Promise<string> {
  const hash = createHash("sha256")
  await frameRepository(hash, directory, signal, stage)
  return hash.digest("hex")
}

/**
 * Feed the same length-framed records as {@link checkoutSnapshot} directly into
 * a caller's running hash, so a composite fingerprint need not frame a nested
 * digest. The records are self-delimiting: their count follows from the first
 * record and from each entry's kind.
 * @throws When the checkout has no HEAD commit.
 */
async function frameRepository(
  hash: HashSink,
  directory: string,
  signal?: AbortSignal,
  stage = "repository",
): Promise<void> {
  await frameSummarized(hash, directory, await summaryRecords(directory, signal, stage))
}

/**
 * Feed `hash` exactly as {@link frameRepository} does and answer the {@link checkoutSnapshot} of that same read, so
 * a proof key and a gate's checkout guard taken at one moment cost one read of the checkout.
 * @throws As {@link frameRepository}.
 */
async function frameRepositorySnapshot(hash: Hash, directory: string): Promise<string> {
  const snapshot = createHash("sha256")
  await frameRepository(
    {
      update: (data: string | NodeJS.ArrayBufferView) => {
        snapshot.update(data)
        return hash.update(data)
      },
    },
    directory,
  )
  return snapshot.digest("hex")
}

/** A checkout's status summary and its whole-index entries, read once concurrently. */
async function summaryRecords(directory: string, signal?: AbortSignal, stage = "state") {
  const started = performance.now()
  const { result, entries } = await gitStatusWithIndex(directory, [...SNAPSHOT_SUMMARY], {
    signal,
    requireUtf8: true,
  })
  if (result.code !== 0) {
    throw exitFailure([...SNAPSHOT_SUMMARY], directory, result)
  }
  // Only HEAD and its branch identify this checkout. A fetch can change upstream
  // headers (including whether Git reports divergence) without changing either.
  const records = result.stdout
    .split("\0")
    .filter(
      (record) =>
        record !== "" &&
        (!record.startsWith(SUMMARY_HEADER_PREFIX) ||
          record.startsWith(SUMMARY_HEAD_PREFIX) ||
          record.startsWith(SUMMARY_BRANCH_PREFIX)),
    )
  return { records, entries, started, signal, stage }
}

/**
 * Porcelain v2 records HEAD and index object IDs and modes, even for conflicts. Read every
 * indexed path too: clean filters and line-ending conversion can hide changes from status.
 * The summary lists untracked files individually, keeping their names in the same Git read.
 * Only untracked repositories and gitlinks include the entire tree under their paths.
 */
async function frameSummarized(
  hash: HashSink,
  directory: string,
  { records, entries, started, signal, stage }: Awaited<ReturnType<typeof summaryRecords>>,
): Promise<void> {
  if (records.includes(UNBORN_SUMMARY)) {
    throw new Error(`checkout has no HEAD commit: ${directory}`)
  }
  const untracked = records
    .filter((record) => record.startsWith(UNTRACKED_SUMMARY_PREFIX))
    .map((record) => record.slice(UNTRACKED_SUMMARY_PREFIX.length))
  for (const output of [...records, ""]) {
    frameRecord(hash, output)
  }
  const trees = new Set([...untracked, ...gitlinkPaths(entries)])
  const paths = new Set([...trackedWorktreePaths(records), ...untracked])
  for (const { path } of entries) {
    paths.add(path)
  }
  let bytes = 0
  await frameEntries(hash, directory, [...paths], {
    signal,
    visit: (path, entry) => {
      bytes += entry.bytes ?? 0
      if (entry.kind === "directory" && trees.has(path)) {
        return frameTree(hash, join(directory, path), signal)
      }
    },
  })
  recordRunWork({ scans: 1, bytes, scanMs: performance.now() - started })
  journalTiming("checkout.snapshot", directory, started, { files: paths.size, bytes, stage })
}

/**
 * What a checkout holds outside the `excluded` tree, whether committed or not: two states with the
 * same content answer the same, so committing work changes nothing and neither does a host edit of
 * that tree. Ignored build output never counts. A private index leaves the checkout's own index, a
 * merge in progress included, untouched, and carries none of the marks that index holds. A repository
 * checked out inside counts as the commit it is at, which Git is not started inside it to read
 * (stageAll in git.ts).
 */
async function hashTreeEntries(directory: string, tree: string, excluded: string): Promise<string> {
  const hash = createHash("sha256")
  const entries = (await gitOk(directory, ["ls-tree", "-r", "-z", tree])).split("\0")
  for (const entry of entries) {
    if (entry !== "" && !inPathTree(entry.slice(entry.indexOf("\t") + 1), excluded)) {
      frameRecord(hash, entry)
    }
  }
  return hash.digest("hex")
}

async function contentIdentity(directory: string, excluded: string): Promise<string> {
  if (await statusClean(directory)) {
    return hashTreeEntries(directory, "HEAD", excluded)
  }
  return hashTreeEntries(directory, await workingTree(directory, "HEAD"), excluded)
}

/** Write the working files and non-ignored untracked files to a tree using a private index seeded from `base`. */
async function workingTree(directory: string, base: string): Promise<string> {
  const name = `makina-identity-${randomUUID()}`
  const indexFile = resolve(
    directory,
    (await gitOk(directory, ["rev-parse", "--git-path", name])).trim(),
  )
  try {
    await gitOk(directory, ["read-tree", base], { indexFile })
    await stageAll(directory, indexFile)
    return (await gitOk(directory, ["write-tree"], { indexFile })).trim()
  } finally {
    await rm(indexFile, { force: true })
  }
}

/**
 * Frame the count of `directory`'s untracked, non-ignored paths and then each path's
 * entry record in sorted order, exactly as {@link checkoutSnapshot} records them at the
 * top level. `visit` sees each entry after its record is framed and may throw to
 * refuse it, which aborts the fingerprint.
 */
async function frameUntrackedEntries(
  hash: HashSink,
  directory: string,
  visit: EntryVisitor,
): Promise<void> {
  await frameEntries(hash, directory, await untrackedPaths(directory), { visit })
}

/** `directory`'s untracked, non-ignored paths. Git lists an untracked repository inside it as its directory alone. */
async function untrackedPaths(directory: string): Promise<string[]> {
  return (
    await gitOk(directory, ["ls-files", "--others", "--exclude-standard", "-z"], {
      requireUtf8: true,
    })
  )
    .split("\0")
    .filter(Boolean)
}

/** Frame the count of `paths` and then each path's entry record in sorted order, `visit` seeing each after it. */
async function frameEntries(
  hash: HashSink,
  directory: string,
  paths: readonly string[],
  { visit, signal }: { visit: EntryVisitor; signal?: AbortSignal },
): Promise<void> {
  const sorted = [...paths].sort(compareCodeUnits)
  frameRecord(hash, String(sorted.length))
  const measured = await mapBounded(
    sorted,
    SNAPSHOT_HASH_CONCURRENCY,
    checkoutEntryReader(directory),
    { parent: signal },
  )
  await frameMeasuredEntries(hash, measured, visit, signal)
}

/** Host-observed checkout identity that a read-only role or a gate sweep must leave untouched. */
interface CheckoutState {
  head: string
  /** The checked-out branch, or empty when HEAD is detached. */
  branch: string
  clean: boolean
  snapshot: string
}

/** Read a checkout's HEAD, branch, cleanliness and content snapshot. */
async function checkoutState(worktree: string, signal?: AbortSignal): Promise<CheckoutState> {
  const summary = await summaryRecords(worktree, signal)
  const hash = createHash("sha256")
  await frameSummarized(hash, worktree, summary)
  const changes = summary.records.filter((record) => !record.startsWith(SUMMARY_HEADER_PREFIX))
  // A summary without any change is clean; changes outside `.makina` are dirty without re-running `statusClean`.
  const clean =
    changes.length === 0 ||
    (changes.some((record) => record.includes(MAKINA_DIR)) && (await statusClean(worktree)))
  return {
    head: summaryHeader(summary.records, SUMMARY_HEAD_PREFIX),
    branch: summaryHeader(summary.records, SUMMARY_BRANCH_PREFIX).replace(SUMMARY_DETACHED, ""),
    clean,
    snapshot: hash.digest("hex"),
  }
}

/** The value of the status summary's header with this prefix, which Git always writes. */
function summaryHeader(records: readonly string[], prefix: string): string {
  return records.find((record) => record.startsWith(prefix))?.slice(prefix.length) ?? ""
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
  contentIdentity,
  DIRTY_STREAMS,
  forceRestore,
  frameRepository,
  frameRepositorySnapshot,
  frameUntrackedEntries,
  restoreCheckout,
  SNAPSHOT_DIFF,
  sameCheckout,
  workingTree,
}
