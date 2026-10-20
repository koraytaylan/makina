import { createHash, type Hash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises"
import { join } from "node:path"
import { git, gitOk } from "./git.ts"

/**
 * Porcelain diff invocation for snapshots: byte-exact binary output with no
 * colour, external diff driver or textconv filter, so a repository or user
 * configuration can neither run programs nor normalize bytes away.
 */
export const SNAPSHOT_DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--binary"]

const READ_CHUNK_BYTES = 65_536
// Distinct single-bit flags, so their sum is their union; O_NONBLOCK keeps a
// file swapped for a FIFO after lstat from stalling the snapshot.
const SAFE_READ_FLAGS = constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK
const MAX_NESTED_REPOSITORY_DEPTH = 8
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
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info) return { path, kind: "missing" }
  if (info.isSymbolicLink()) {
    const target = await readlink(file)
    return { path, kind: "symlink", mode: info.mode, digest: sha256(target) }
  }
  if (info.isDirectory()) return { path, kind: "directory", mode: info.mode }
  if (!info.isFile()) return { path, kind: "special", mode: info.mode }
  return regularFileEntry(file, path)
}

async function regularFileEntry(file: string, path: string): Promise<SnapshotEntry> {
  const handle = await open(file, SAFE_READ_FLAGS).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ELOOP") throw error
  })
  if (!handle) return { path, kind: "missing" }
  try {
    const info = await handle.stat()
    if (!info.isFile()) return { path, kind: "special", mode: info.mode }
    const hash = createHash("sha256")
    let bytes = 0
    const stream = handle.createReadStream({ autoClose: false, highWaterMark: READ_CHUNK_BYTES })
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      hash.update(chunk)
      bytes += chunk.byteLength
    }
    return { path, kind: "file", mode: info.mode, bytes, digest: hash.digest("hex") }
  } finally {
    await handle.close()
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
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

async function snapshotRepository(hash: Hash, directory: string, depth: number): Promise<void> {
  const head = await git(directory, ["rev-parse", "--verify", "--quiet", "HEAD"])
  if (head.code !== 0 && depth === 0) throw new Error(`checkout has no HEAD commit: ${directory}`)
  const born = head.code === 0
  const streams = await Promise.all(
    (born ? SNAPSHOT_STREAMS : UNBORN_STREAMS).map((args) => gitOk(directory, args)),
  )
  for (const output of [born ? head.stdout : "unborn", ...streams]) frameRecord(hash, output)
  const paths = (await gitOk(directory, ["ls-files", "--others", "--exclude-standard", "-z"]))
    .split("\0")
    .filter(Boolean)
    .sort()
  frameRecord(hash, String(paths.length))
  // Entries feed one running hash, so they are recorded strictly in sorted order.
  await paths.reduce(async (previous, path) => {
    await previous
    const entry = await snapshotEntry(directory, path)
    frameRecord(hash, JSON.stringify(entry))
    if (entry.kind === "directory") await snapshotNested(hash, join(directory, path), depth + 1)
  }, Promise.resolve())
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
const HOST_REF_PREFIXES = ["refs/heads/makina/", "refs/heads/plan/", "refs/heads/plans/"]
/** Shared repository files, relative to the common Git directory, that change Git behavior. */
const SHARED_CONTROL_PATHS = ["config", "hooks", "info"]
/** Ref names cannot contain spaces, so `oid name` lines split unambiguously. */
const REF_FIELD_SEPARATOR = " "
const REF_FIELDS = ["objectname", "refname"]
const REF_FORMAT = `--format=${REF_FIELDS.map((field) => `%(${field})`).join(REF_FIELD_SEPARATOR)}`
const WORKTREE_BRANCH_PREFIX = "branch "

/**
 * Repository state that every linked worktree shares with its source
 * repository: refs (tags, stash, notes, remotes and branches) plus the common
 * config, hooks and info files. Checkout snapshots cannot see it, because a
 * linked worktree writes it into the common Git directory.
 */
export interface SharedGitState {
  /** Ref name to object ID, including refs/stash and tags. */
  refs: Map<string, string>
  /** Branches checked out in some registered worktree when the state was read. */
  checkedOut: Set<string>
  /** Length-framed digest of the common config, hooks and info entries. */
  control: string
}

/**
 * Read the shared repository state of `directory` from the host side.
 * Only entries the host owns concurrently are later excluded, by
 * {@link sharedGitStateChanges}; the read itself records everything.
 */
export async function sharedGitState(directory: string): Promise<SharedGitState> {
  const [refsOutput, worktrees, commonDir] = await Promise.all([
    gitOk(directory, ["for-each-ref", REF_FORMAT]),
    gitOk(directory, ["worktree", "list", "--porcelain"]),
    gitOk(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ])
  const refs = new Map<string, string>()
  for (const line of refsOutput.split("\n")) {
    const split = line.indexOf(REF_FIELD_SEPARATOR)
    if (split > 0) refs.set(line.slice(split + 1), line.slice(0, split))
  }
  const checkedOut = new Set(
    worktrees
      .split("\n")
      .filter((line) => line.startsWith(WORKTREE_BRANCH_PREFIX))
      .map((line) => line.slice(WORKTREE_BRANCH_PREFIX.length)),
  )
  return { refs, checkedOut, control: await controlDigest(commonDir.trim()) }
}

/** Digest the shared control files in sorted order without following links. */
async function controlDigest(commonDir: string): Promise<string> {
  const hash = createHash("sha256")
  const nested = await Promise.all(
    SHARED_CONTROL_PATHS.map(async (path) => {
      const entry = await snapshotEntry(commonDir, path)
      if (entry.kind !== "directory") return [path]
      const children = await readdir(join(commonDir, path), { recursive: true })
      return [path, ...children.map((child) => join(path, child))]
    }),
  )
  const paths = nested.flat().sort()
  frameRecord(hash, String(paths.length))
  await paths.reduce(async (previous, path) => {
    await previous
    frameRecord(hash, JSON.stringify(await snapshotEntry(commonDir, path)))
  }, Promise.resolve())
  return hash.digest("hex")
}

/**
 * Describe every shared-state difference between two reads, skipping refs the
 * host may legitimately move concurrently: its own task, plan and planning
 * namespaces, and branches checked out by a registered worktree at either
 * read, whose movement each owning checkout's own guards police.
 */
export function sharedGitStateChanges(before: SharedGitState, after: SharedGitState): string[] {
  const owned = new Set([...before.checkedOut, ...after.checkedOut])
  const names = [...new Set([...before.refs.keys(), ...after.refs.keys()])].sort()
  const changes = names
    .filter(
      (name) =>
        !(owned.has(name) || HOST_REF_PREFIXES.some((prefix) => name.startsWith(prefix))) &&
        before.refs.get(name) !== after.refs.get(name),
    )
    .map((name) => `ref ${name}`)
  if (before.control !== after.control) changes.push("repository config, hooks or info")
  return changes
}
