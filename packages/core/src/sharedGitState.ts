import { createHash } from "node:crypto"
import { readdir, realpath } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { PLAN_BRANCH_PREFIX, PLANNING_BRANCH_PREFIX, TASK_BRANCH_PREFIX } from "./checkpoint.ts"
import { compareCodeUnits } from "./compare.ts"
import { BUILD_KEY, buildRoot, SCRATCH_PREFIX } from "./execution.ts"
import { unlessAbsent } from "./fsPath.ts"
import { gitOk } from "./git.ts"
import { COMMON_DIRECTORY_FILE, WORKTREE_CONFIGURATION } from "./gitDirectoryNames.ts"
import { BRANCH_REF_PREFIX, gitCommonDir } from "./gitRepository.ts"
import { listWorktrees, parseWorktreeListing } from "./gitWorktree.ts"
import { forEachSequentially } from "./sequential.ts"
import { frameRecord, type SnapshotEntry, snapshotEntry } from "./snapshotEntries.ts"

/**
 * Ref namespaces the host itself moves while other work runs: per-task
 * branches, plan integration branches and planning branches.
 */
const HOST_REF_PREFIXES = [
  `${BRANCH_REF_PREFIX}${TASK_BRANCH_PREFIX}`,
  `${BRANCH_REF_PREFIX}${PLAN_BRANCH_PREFIX}`,
  `${BRANCH_REF_PREFIX}${PLANNING_BRANCH_PREFIX}`,
]
/**
 * Shared repository files, relative to the common Git directory, that change
 * Git behavior: config, hooks and info, the object alternates that borrow
 * objects from other repositories, and the shallow boundary. With config go
 * the two files that decide which configuration is read there: `commondir`,
 * which names another directory as the one whose config is read and which no
 * main Git directory holds, and `config.worktree`, read once the repository
 * enables worktree configuration. Only the exact alternates files are listed,
 * not all of `objects/info`, whose commit-graph and packs files change during
 * routine maintenance. The whole `info` directory is digested so any future
 * behavior-bearing file there fails closed, except {@link GENERATED_INFO_PATHS},
 * which routine maintenance also regenerates.
 *
 * A linked checkout's own `commondir` and `config.worktree`, in its own Git
 * directory, are not here: the digest is the same from every checkout of a
 * repository, and the host adds and removes checkouts while other work runs.
 */
const SHARED_CONTROL_PATHS = [
  COMMON_DIRECTORY_FILE,
  "config",
  WORKTREE_CONFIGURATION,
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
const SHARED_CONTROL_CHANGE = "repository config, hooks, info, object alternates or shallow state"
/** Ref names cannot contain spaces, so `oid name` lines split unambiguously. */
const REF_FIELD_SEPARATOR = " "
const REF_FIELDS = ["objectname", "refname"]
const REF_FORMAT = `--format=${REF_FIELDS.map((field) => `%(${field})`).join(REF_FIELD_SEPARATOR)}`

/** One registered worktree as a shared-state read observed it. */
interface RegisteredWorktree {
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
interface SharedGitState {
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
async function sharedGitState(directory: string): Promise<SharedGitState> {
  const [refsOutput, worktrees, control] = await Promise.all([
    gitOk(directory, ["for-each-ref", REF_FORMAT]),
    listWorktrees(directory),
    sharedControlDigest(directory),
  ])
  const refs = new Map<string, string>()
  for (const line of refsOutput.split("\n")) {
    const split = line.indexOf(REF_FIELD_SEPARATOR)
    if (split > 0) {
      refs.set(line.slice(split + 1), line.slice(0, split))
    }
  }
  return { refs, worktrees: await registeredWorktrees(worktrees), control }
}

/**
 * Digest only the shared control entries ({@link SharedGitState.control}) of the
 * repository containing `directory`, without listing refs or worktrees; it equals
 * the `control` field {@link sharedGitState} reports for the same state.
 */
async function sharedControlDigest(directory: string): Promise<string> {
  return controlDigest(await gitCommonDir(directory))
}

/**
 * Map every worktree in a NUL-separated porcelain listing (records start with
 * a `worktree` field) to its branch and staleness, keyed by real path so a
 * guarded checkout reached through a linked temporary directory still
 * matches; a missing (prunable) path stays literal and is stale.
 */
async function registeredWorktrees(listing: string): Promise<Map<string, RegisteredWorktree>> {
  return new Map(
    await Promise.all(
      parseWorktreeListing(listing).map(
        async ({ path, branch, prunable }): Promise<[string, RegisteredWorktree]> => {
          const resolved = await resolvedPath(path)
          const entry: RegisteredWorktree = { stale: prunable || resolved.missing }
          if (branch !== undefined) {
            entry.branch = branch
          }
          return [resolved.path, entry]
        },
      ),
    ),
  )
}

/** Resolve `path` through links, keeping it literal when it no longer exists. */
async function realOrListedPath(path: string): Promise<string> {
  return (await resolvedPath(path)).path
}

function resolvedPath(path: string): Promise<{ path: string; missing: boolean }> {
  return unlessAbsent(
    realpath(path).then((real) => ({ path: real, missing: false })),
    { path, missing: true },
  )
}

/**
 * Real path of the shared build root holding every checkout's build directory,
 * so {@link sharedGitStateChanges} also exempts host disposable checkouts rooted
 * at any other worktree of the repository (planning discovery, admission
 * witnesses, review batches). It is {@link buildRoot} itself, so the two
 * layouts cannot drift; it stays literal until it first exists.
 */
function sharedHostScratchRoot(): Promise<string> {
  return realOrListedPath(buildRoot())
}

/**
 * Whether the detached registration at `path` is a host disposable checkout
 * under `hostScratch`: `withDisposableScratchCheckout` places each one at a
 * named path inside a per-call `scratch-*` directory of a build directory,
 * which is any SHA-256 hex key directory of the shared build root
 * ({@link sharedHostScratchRoot}).
 */
function hostScratchCheckout(hostScratch: string, path: string): boolean {
  const [key, scratch, ...checkout] = relative(hostScratch, path).split(sep)
  return (
    key !== undefined &&
    BUILD_KEY.test(key) &&
    scratch !== undefined &&
    scratch.length > SCRATCH_PREFIX.length &&
    scratch.startsWith(SCRATCH_PREFIX) &&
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
      if (entry.kind !== "directory") {
        return { path, entry, children: [] }
      }
      const children = (await readdir(join(commonDir, path), { recursive: true }))
        .map((child) => join(path, child))
        .filter((child) => !GENERATED_INFO_PATHS.has(child))
      let choice3: SnapshotEntry
      if (children.length > 0) {
        choice3 = entry
      } else {
        choice3 = { path, kind: "missing" }
      }
      const recorded: SnapshotEntry = choice3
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
 * build directory under the shared build root `hostScratch`
 * ({@link sharedHostScratchRoot}), where concurrent host disposable checkouts
 * live. A removal is also exempt when the first read
 * already saw the registration stale, since concurrent host disposals prune
 * those.
 */
function sharedGitStateChanges(
  before: SharedGitState,
  after: SharedGitState,
  guarded: string,
  hostScratch: string,
): string[] {
  const foreign = (path: string) => !(path === guarded || path.startsWith(`${guarded}${sep}`))
  const hostRef = (name: string) => HOST_REF_PREFIXES.some((prefix) => name.startsWith(prefix))
  const owned = new Set(
    [...before.worktrees]
      .filter(([path]) => foreign(path))
      .flatMap(([, { branch }]) => {
        if (branch === undefined) {
          return []
        }
        return [branch]
      }),
  )
  const names = [...new Set([...before.refs.keys(), ...after.refs.keys()])].sort(compareCodeUnits)
  const changes = names
    .filter(
      (name) =>
        !(owned.has(name) || hostRef(name)) && before.refs.get(name) !== after.refs.get(name),
    )
    .map((name) => `ref ${name}`)
  // Only the guarded checkout itself is exempt: a worktree registered beneath it is not its own.
  const exempt = (path: string, { branch }: RegisteredWorktree) => {
    if (path === guarded) {
      return true
    }
    if (branch === undefined) {
      return hostScratchCheckout(hostScratch, path)
    }
    return hostRef(branch)
  }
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
  if (before.control !== after.control) {
    changes.push(SHARED_CONTROL_CHANGE)
  }
  return changes
}

export type { RegisteredWorktree, SharedGitState }
export {
  realOrListedPath,
  SHARED_CONTROL_CHANGE,
  sharedControlDigest,
  sharedGitState,
  sharedGitStateChanges,
  sharedHostScratchRoot,
}
