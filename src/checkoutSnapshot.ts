import { createHash, type Hash } from "node:crypto"
import { constants, type Stats } from "node:fs"
import { open, readdir, readlink, realpath } from "node:fs/promises"
import { basename, dirname, join, relative, sep } from "node:path"
import { PLAN_BRANCH_PREFIX, PLANNING_BRANCH_PREFIX, TASK_BRANCH_PREFIX } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { buildDirectory } from "./execution.ts"
import { isAbsentPathError, lstatIfPresent } from "./fsPath.ts"
import { git, gitCommonDir, gitOk, revParse, statusClean } from "./git.ts"
import { forEachSequentially } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"

/**
 * Porcelain diff invocation for snapshots: binary output with no colour,
 * external diff driver or textconv filter. These flags disable only those
 * configured programs; comparing the working tree still applies
 * `.gitattributes` clean filters (`filter.<driver>.clean` runs a program) and
 * eol/autocrlf normalization, so this is not by itself a byte-exact proof.
 */
export const SNAPSHOT_DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--binary"]

const READ_CHUNK_BYTES = 65_536
// Distinct single-bit flags, so their sum is their union; O_NONBLOCK keeps a
// file swapped for a FIFO after lstat from stalling the snapshot.
const SAFE_READ_FLAGS = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK
const MAX_NESTED_REPOSITORY_DEPTH = 8
/**
 * Every dirty byte relative to HEAD: untracked-inclusive status, the working
 * tree against HEAD and the index against HEAD. Callers frame each stream so
 * staged and unstaged state cannot collide.
 */
export const DIRTY_STREAMS = [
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

/** Content-free description of one checkout entry; `digest` covers regular-file bytes or a link target. */
export interface SnapshotEntry {
  path: string
  kind: "missing" | "file" | "symlink" | "directory" | "special"
  mode?: number
  bytes?: number
  digest?: string
}

/** Feed one length-prefixed record so adjacent streams or files can never alias one another. */
export function frameRecord(hash: Hash, value: string | Uint8Array): void {
  const bytes = typeof value === "string" ? Buffer.from(value) : value
  hash.update(`${bytes.byteLength}:`)
  hash.update(bytes)
}

/**
 * Describe a checkout-relative entry without following links or blocking on
 * special files: regular files are streamed through SHA-256 with bounded
 * memory, links record their target, and vanished entries are recorded as
 * missing rather than refused.
 */
export async function snapshotEntry(root: string, path: string): Promise<SnapshotEntry> {
  const file = join(root, path)
  // A parent replaced by a file (`ENOTDIR`) vanished the entry just as `ENOENT` does.
  const info = await lstatIfPresent(file)
  if (!info) return { path, kind: "missing" }
  if (info.isSymbolicLink()) {
    const target = await readlink(file)
    return { path, kind: "symlink", mode: info.mode, digest: sha256Hex(target) }
  }
  if (info.isDirectory()) return { path, kind: "directory", mode: info.mode }
  if (!info.isFile()) return { path, kind: "special", mode: info.mode }
  return regularFileEntry(file, path)
}

async function regularFileEntry(file: string, path: string): Promise<SnapshotEntry> {
  try {
    const { info, bytes, digest } = await hashRegularFile(file)
    return { path, kind: "file", mode: info.mode, bytes, digest: digest.toString("hex") }
  } catch (error) {
    if (error instanceof RegularFileMismatchError) {
      return { path, kind: "special", mode: error.info.mode }
    }
    if (isAbsentPathError(error) || (error as NodeJS.ErrnoException).code === "ELOOP")
      return { path, kind: "missing" }
    throw error
  }
}

/** The opened path no longer names a regular file, or not the expected one. */
export class RegularFileMismatchError extends Error {
  /** Status of the handle that was actually opened. */
  readonly info: Stats

  constructor(path: string, info: Stats) {
    super(`'${path}' is not the expected regular file`)
    this.info = info
  }
}

/** Status, length and SHA-256 digest of one regular file read through a single handle. */
export interface RegularFileHash {
  info: Stats
  bytes: number
  digest: Buffer
}

/**
 * Stream a regular file through SHA-256 with bounded memory, without following
 * a final link or blocking on a FIFO: the opened handle itself must be a
 * regular file and, when `expected` is given, the same device and inode, so a
 * path swapped after an earlier `lstat` fails closed. `signal` is checked
 * between chunks.
 * @throws {RegularFileMismatchError} When the handle is not a regular file or
 *   not the expected one.
 * @throws The open error (for example `ENOENT`, or `ELOOP` for a link), or the
 *   abort reason when `signal` aborts.
 */
export async function hashRegularFile(
  path: string,
  options: { expected?: Stats; signal?: AbortSignal } = {},
): Promise<RegularFileHash> {
  const { expected, signal } = options
  signal?.throwIfAborted()
  const handle = await open(path, SAFE_READ_FLAGS)
  try {
    const info = await handle.stat()
    if (
      !info.isFile() ||
      (expected !== undefined && (info.dev !== expected.dev || info.ino !== expected.ino))
    ) {
      throw new RegularFileMismatchError(path, info)
    }
    const hash = createHash("sha256")
    let bytes = 0
    const stream = handle.createReadStream({ autoClose: false, highWaterMark: READ_CHUNK_BYTES })
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      signal?.throwIfAborted()
      hash.update(chunk)
      bytes += chunk.byteLength
    }
    signal?.throwIfAborted()
    return { info, bytes, digest: hash.digest() }
  } finally {
    await handle.close()
  }
}

/**
 * Fingerprint HEAD, branch, staged, unstaged and untracked state, including
 * untracked nested repositories; ignored dependency/build output is
 * intentionally excluded. Every stream and entry is length-framed.
 */
export async function checkoutSnapshot(directory: string): Promise<string> {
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
export function frameRepository(hash: Hash, directory: string): Promise<void> {
  return snapshotRepository(hash, directory, 0)
}

async function snapshotRepository(hash: Hash, directory: string, depth: number): Promise<void> {
  const head = await git(directory, ["rev-parse", "--verify", "--quiet", "HEAD"])
  if (head.code !== 0 && depth === 0) throw new Error(`checkout has no HEAD commit: ${directory}`)
  const born = head.code === 0
  const streams = await Promise.all(
    (born ? SNAPSHOT_STREAMS : UNBORN_STREAMS).map((args) => gitOk(directory, args)),
  )
  for (const output of [born ? head.stdout : "unborn", ...streams]) frameRecord(hash, output)
  await frameUntrackedWith(hash, directory, {
    // A nested repository's records follow its own entry's record.
    after: async (path, entry) => {
      if (entry.kind === "directory") await snapshotNested(hash, join(directory, path), depth + 1)
    },
  })
}

/** Called for one untracked entry while it is framed; a throw aborts the fingerprint. */
type UntrackedEntryVisitor = (path: string, entry: SnapshotEntry) => Promise<void> | void

/**
 * Frame the count of `directory`'s untracked, non-ignored paths, then each entry in
 * sorted order, calling `before` ahead of and `after` behind that entry's record.
 */
async function frameUntrackedWith(
  hash: Hash,
  directory: string,
  visitors: { before?: UntrackedEntryVisitor; after?: UntrackedEntryVisitor },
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
    await visitors.before?.(path, entry)
    frameRecord(hash, JSON.stringify(entry))
    await visitors.after?.(path, entry)
  })
}

/**
 * Frame the count of `directory`'s untracked, non-ignored paths and then each path's
 * entry record in sorted order, exactly as {@link checkoutSnapshot} records them at the
 * top level. `visit` sees each entry before its record is framed and may throw to
 * refuse it, which aborts the fingerprint.
 */
export function frameUntrackedEntries(
  hash: Hash,
  directory: string,
  visit: UntrackedEntryVisitor,
): Promise<void> {
  return frameUntrackedWith(hash, directory, { before: visit })
}

/** Git lists an untracked nested repository as `dir/`; fold in its full state, not just its name. */
async function snapshotNested(hash: Hash, directory: string, depth: number): Promise<void> {
  if (depth > MAX_NESTED_REPOSITORY_DEPTH)
    throw new Error(`untracked repositories nest deeper than ${MAX_NESTED_REPOSITORY_DEPTH} levels`)
  const top = await git(directory, ["rev-parse", "--show-toplevel"])
  const [own, listed] = await Promise.all([
    top.code === 0 ? realpath(top.stdout.trim()) : undefined,
    realpath(directory),
  ])
  if (own !== listed)
    throw new Error(`untracked directory is not a nested repository: ${directory}`)
  await snapshotRepository(hash, directory, depth)
}

/**
 * Ref namespaces the host itself moves while other work runs: per-task
 * branches, plan integration branches and planning branches.
 */
const HOST_REF_PREFIXES = [
  `refs/heads/${TASK_BRANCH_PREFIX}`,
  `refs/heads/${PLAN_BRANCH_PREFIX}`,
  `refs/heads/${PLANNING_BRANCH_PREFIX}`,
]
/**
 * Shared repository files, relative to the common Git directory, that change
 * Git behavior: config, hooks and info, the object alternates that borrow
 * objects from other repositories, and the shallow boundary. Only the exact
 * alternates files are listed, not all of `objects/info`, whose commit-graph
 * and packs files change during routine maintenance. The whole `info`
 * directory is digested so any future behavior-bearing file there fails
 * closed, except {@link GENERATED_INFO_PATHS}, which routine maintenance also
 * regenerates.
 */
const SHARED_CONTROL_PATHS = [
  "config",
  "hooks",
  "info",
  "objects/info/alternates",
  "objects/info/http-alternates",
  "shallow",
]
/**
 * Generated entries skipped inside {@link SHARED_CONTROL_PATHS}: `info/refs` is
 * `git update-server-info` output, rewritten by every repack (and so by
 * `git gc --auto` after a concurrent host commit), and only the dumb HTTP
 * transport reads it; it never changes local Git behavior.
 */
const GENERATED_INFO_PATHS = new Set([join("info", "refs")])
/** Change label for any difference in {@link SHARED_CONTROL_PATHS}. */
export const SHARED_CONTROL_CHANGE =
  "repository config, hooks, info, object alternates or shallow state"
/** Ref names cannot contain spaces, so `oid name` lines split unambiguously. */
const REF_FIELD_SEPARATOR = " "
const REF_FIELDS = ["objectname", "refname"]
const REF_FORMAT = `--format=${REF_FIELDS.map((field) => `%(${field})`).join(REF_FIELD_SEPARATOR)}`
const WORKTREE_PATH_PREFIX = "worktree "
const WORKTREE_BRANCH_PREFIX = "branch "
const WORKTREE_PRUNABLE_PREFIX = "prunable"
/** Directory-name prefix of each per-call scratch directory under a build directory. */
const HOST_SCRATCH_PREFIX = "scratch-"
/** One checkout's build-directory name under the shared build root: its SHA-256 hex key. */
const BUILD_KEY = /^[0-9a-f]{64}$/

/** One registered worktree as a shared-state read observed it. */
export interface RegisteredWorktree {
  /** The checked-out branch ref, or undefined when HEAD is detached (or unborn bare). */
  branch?: string
  /** Git already listed it prunable, or its path no longer existed. */
  stale: boolean
}

/**
 * Repository state that every linked worktree shares with its source
 * repository: refs (tags, stash, notes, remotes and branches) plus the common
 * config, hooks, info, object alternates and shallow files. Checkout snapshots cannot see it, because a
 * linked worktree writes it into the common Git directory.
 */
export interface SharedGitState {
  /** Ref name to object ID, including refs/stash and tags. */
  refs: Map<string, string>
  /** Real path (literal when missing) of every registered worktree, detached ones included. */
  worktrees: Map<string, RegisteredWorktree>
  /** Length-framed digest of the common config, hooks, info, alternates and shallow entries. */
  control: string
}

/**
 * Read the shared repository state of `directory` from the host side.
 * Only entries the host owns concurrently are later excluded, by
 * {@link sharedGitStateChanges}; the read itself records everything.
 */
export async function sharedGitState(directory: string): Promise<SharedGitState> {
  const [refsOutput, worktrees, control] = await Promise.all([
    gitOk(directory, ["for-each-ref", REF_FORMAT]),
    gitOk(directory, ["worktree", "list", "--porcelain", "-z"]),
    sharedControlDigest(directory),
  ])
  const refs = new Map<string, string>()
  for (const line of refsOutput.split("\n")) {
    const split = line.indexOf(REF_FIELD_SEPARATOR)
    if (split > 0) refs.set(line.slice(split + 1), line.slice(0, split))
  }
  return { refs, worktrees: await registeredWorktrees(worktrees), control }
}

/**
 * Digest only the shared control entries ({@link SharedGitState.control}) of the
 * repository containing `directory`, without listing refs or worktrees; it equals
 * the `control` field {@link sharedGitState} reports for the same state.
 */
export async function sharedControlDigest(directory: string): Promise<string> {
  return controlDigest(await gitCommonDir(directory))
}

/**
 * Map every worktree in a NUL-separated porcelain listing (records start with
 * a `worktree` field) to its branch and staleness, keyed by real path so a
 * guarded checkout reached through a linked temporary directory still
 * matches; a missing (prunable) path stays literal and is stale.
 */
async function registeredWorktrees(listing: string): Promise<Map<string, RegisteredWorktree>> {
  const records: { listed: string; branch?: string; prunable: boolean }[] = []
  for (const field of listing.split("\0")) {
    const record = records.at(-1)
    if (field.startsWith(WORKTREE_PATH_PREFIX))
      records.push({ listed: field.slice(WORKTREE_PATH_PREFIX.length), prunable: false })
    else if (record && field.startsWith(WORKTREE_BRANCH_PREFIX))
      record.branch = field.slice(WORKTREE_BRANCH_PREFIX.length)
    else if (
      record &&
      (field === WORKTREE_PRUNABLE_PREFIX || field.startsWith(`${WORKTREE_PRUNABLE_PREFIX} `))
    )
      record.prunable = true
  }
  return new Map(
    await Promise.all(
      records.map(async ({ listed, branch, prunable }): Promise<[string, RegisteredWorktree]> => {
        const resolved = await resolvedPath(listed)
        const entry: RegisteredWorktree = { stale: prunable || resolved.missing }
        if (branch !== undefined) entry.branch = branch
        return [resolved.path, entry]
      }),
    ),
  )
}

/** Resolve `path` through links, keeping it literal when it no longer exists. */
export async function realOrListedPath(path: string): Promise<string> {
  return (await resolvedPath(path)).path
}

async function resolvedPath(path: string): Promise<{ path: string; missing: boolean }> {
  try {
    return { path: await realpath(path), missing: false }
  } catch (error) {
    if (!isAbsentPathError(error)) throw error
    return { path, missing: true }
  }
}

/**
 * Real path of the build directory under which every host disposable scratch
 * checkout of `root` lives (see `withDisposableScratchCheckout`), for
 * {@link sharedGitStateChanges}; it stays literal until it first exists.
 */
export function hostScratchRoot(root: string): Promise<string> {
  return realOrListedPath(buildDirectory(root))
}

/**
 * Real path of the shared build root holding every checkout's build directory,
 * so {@link sharedGitStateChanges} also exempts host disposable checkouts rooted
 * at any other worktree of the repository (planning discovery, admission
 * witnesses, review batches). Derived from {@link buildDirectory} itself so the
 * two layouts cannot drift; it stays literal until it first exists.
 */
export function sharedHostScratchRoot(): Promise<string> {
  return realOrListedPath(dirname(buildDirectory(sep)))
}

/**
 * Whether the detached registration at `path` is a host disposable checkout
 * under `hostScratch`: `withDisposableScratchCheckout` places each one at a
 * named path inside a per-call `scratch-*` directory of a build directory,
 * which is any 64-hex key directory of the shared build root
 * ({@link sharedHostScratchRoot}), or `hostScratch` itself when it is one
 * checkout's build directory ({@link hostScratchRoot}).
 */
function hostScratchCheckout(hostScratch: string, path: string): boolean {
  const components = relative(hostScratch, path).split(sep)
  if (!BUILD_KEY.test(basename(hostScratch))) {
    const key = components.shift()
    if (key === undefined || !BUILD_KEY.test(key)) return false
  }
  const [scratch, ...checkout] = components
  return (
    scratch !== undefined &&
    scratch.length > HOST_SCRATCH_PREFIX.length &&
    scratch.startsWith(HOST_SCRATCH_PREFIX) &&
    checkout.length > 0
  )
}

/**
 * Digest the shared control files in sorted order without following links. A
 * control directory holding nothing but generated entries is recorded as
 * missing, since it changes no behavior and maintenance may create it.
 */
async function controlDigest(commonDir: string): Promise<string> {
  const hash = createHash("sha256")
  const nested = await Promise.all(
    SHARED_CONTROL_PATHS.map(async (path) => {
      const entry = await snapshotEntry(commonDir, path)
      if (entry.kind !== "directory") return { path, entry, children: [] }
      const children = (await readdir(join(commonDir, path), { recursive: true }))
        .map((child) => join(path, child))
        .filter((child) => !GENERATED_INFO_PATHS.has(child))
      const recorded: SnapshotEntry = children.length > 0 ? entry : { path, kind: "missing" }
      return { path, entry: recorded, children }
    }),
  )
  // Reuse each top-level read so the recorded kind is the one that decided recursion.
  const topLevel = new Map(nested.map(({ path, entry }) => [path, entry]))
  const paths = nested.flatMap(({ path, children }) => [path, ...children]).sort()
  frameRecord(hash, String(paths.length))
  await forEachSequentially(paths, async (path) => {
    const entry = topLevel.get(path) ?? (await snapshotEntry(commonDir, path))
    frameRecord(hash, JSON.stringify(entry))
  })
  return hash.digest("hex")
}

/**
 * Describe every shared-state difference between two reads, skipping refs the
 * host may legitimately move concurrently: its own task, plan and planning
 * namespaces, and branches a worktree already held at the first read, whose
 * movement each owning checkout's own guards police. Worktrees at or under the
 * real path `guarded` (the checkout whose commands ran between the reads) own
 * nothing, so a command there cannot exempt a branch it moved or created
 * merely by checking that branch out itself. Neither can a branch first held
 * between the reads, wherever its worktree lives, so `git worktree add -b
 * <branch> <elsewhere>` cannot exempt the branch it creates.
 *
 * Every worktree registered or removed between the reads is reported, as
 * `worktree <path>` or `removed worktree <path>`, unless its branch lies in a
 * host namespace, it is `guarded` itself (whose own checkout guards police
 * it; a worktree registered beneath it is still reported), or it is a
 * detached checkout inside a per-call `scratch-*` directory of a checkout's
 * build directory under `hostScratch` ({@link sharedHostScratchRoot}, or a
 * single checkout's {@link hostScratchRoot}), where concurrent host disposable
 * checkouts live. A removal is also exempt when the first read
 * already saw the registration stale, since concurrent host disposals prune
 * those. Without `hostScratch` a caller cannot tell concurrent host disposable
 * checkouts apart, so detached registrations are not compared at all.
 */
export function sharedGitStateChanges(
  before: SharedGitState,
  after: SharedGitState,
  guarded?: string,
  hostScratch?: string,
): string[] {
  const foreign = (path: string) =>
    guarded === undefined || !(path === guarded || path.startsWith(`${guarded}${sep}`))
  const hostRef = (name: string) => HOST_REF_PREFIXES.some((prefix) => name.startsWith(prefix))
  const owned = new Set(
    [...before.worktrees]
      .filter(([path]) => foreign(path))
      .flatMap(([, { branch }]) => (branch === undefined ? [] : [branch])),
  )
  const names = [...new Set([...before.refs.keys(), ...after.refs.keys()])].sort()
  const changes = names
    .filter(
      (name) =>
        !(owned.has(name) || hostRef(name)) && before.refs.get(name) !== after.refs.get(name),
    )
    .map((name) => `ref ${name}`)
  const hostDisposable = (path: string) =>
    hostScratch === undefined || hostScratchCheckout(hostScratch, path)
  // Only the guarded checkout itself is exempt: a worktree registered beneath it is not its own.
  const exempt = (path: string, { branch }: RegisteredWorktree) =>
    path === guarded || (branch === undefined ? hostDisposable(path) : hostRef(branch))
  const difference = (
    from: SharedGitState,
    to: SharedGitState,
    label: string,
    keep: (entry: RegisteredWorktree) => boolean,
  ) =>
    [...from.worktrees]
      .filter(([path, entry]) => !(to.worktrees.has(path) || exempt(path, entry)) && keep(entry))
      .map(([path]) => `${label} ${path}`)
      .sort(compareCodeUnits)
  changes.push(
    ...difference(after, before, "worktree", () => true),
    ...difference(before, after, "removed worktree", (entry) => !entry.stale),
  )
  if (before.control !== after.control) changes.push(SHARED_CONTROL_CHANGE)
  return changes
}

/** Host-observed checkout identity that a read-only role or a gate sweep must leave untouched. */
export interface CheckoutState {
  head: string
  /** The checked-out branch, or empty when HEAD is detached. */
  branch: string
  clean: boolean
  snapshot: string
}

/**
 * Read a checkout's HEAD, branch, cleanliness and content snapshot. The Git
 * reads run in sequence so concurrent status refreshes never contend for the
 * index lock.
 */
export async function checkoutState(worktree: string): Promise<CheckoutState> {
  const head = await revParse(worktree, "HEAD")
  const branch = (await gitOk(worktree, ["branch", "--show-current"])).trim()
  const clean = await statusClean(worktree)
  const snapshot = await checkoutSnapshot(worktree)
  return { head, branch, clean, snapshot }
}

/** Whether two reads name the same HEAD, branch and checkout content. */
export function sameCheckout(left: CheckoutState, right: CheckoutState): boolean {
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
export async function restoreCheckout(
  worktree: string,
  before: CheckoutState,
  options: { allowDetached: boolean },
): Promise<boolean> {
  // A checkout that was dirty in `before` holds work this restore must never discard.
  if (!(before.clean && (before.branch || options.allowDetached))) return false
  try {
    await gitOk(
      worktree,
      before.branch
        ? ["checkout", "--force", before.branch]
        : ["checkout", "--force", "--detach", before.head],
    )
    await gitOk(worktree, ["reset", "--hard", before.head])
    // Without -x, ignored dependency and build output survives.
    await gitOk(worktree, ["clean", "-fd"])
    return sameCheckout(before, await checkoutState(worktree))
  } catch {
    return false
  }
}
