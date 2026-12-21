import { posix } from "node:path"
import { asRefusal } from "./errorMessage.ts"
import { git, gitOk } from "./git.ts"
import { nearestGitEntry } from "./gitDirectoryGuard.ts"
import { GIT_ENTRY } from "./gitDirectoryNames.ts"
import { exitFailure, type GitOptions, type RunResult } from "./gitProcess.ts"
import { statusClean } from "./gitStatus.ts"

/** The `--git-common-dir` query every common-directory read shares, so one query serves each caller. */
const COMMON_DIR_QUERY = ["rev-parse", "--path-format=absolute", "--git-common-dir"]

/**
 * Resolve the absolute shared (common) Git directory of the repository containing `cwd`,
 * which every linked worktree of one repository reports identically; throws outside one.
 */
async function gitCommonDir(cwd: string): Promise<string> {
  return (await gitOk(cwd, COMMON_DIR_QUERY)).trim()
}

/** Resolve a Git reference to its trimmed revision output, refusing unresolved references. */
const revParse = (cwd: string, ref: string) =>
  gitOk(cwd, ["rev-parse", ref]).then((out) => out.trim())

/** The prefix of a branch's full reference name. */
const BRANCH_REF_PREFIX = "refs/heads/"

/**
 * The HEAD commit and checked-out branch of `cwd` in one Git invocation, the branch empty when HEAD is
 * detached, as {@link revParse} and {@link currentBranch} would read them. Undefined when Git cannot
 * answer both, such as on an unborn branch, or HEAD names something other than a branch, so the caller
 * reads them apart and reports exactly what they find.
 */
async function headAndBranch(cwd: string): Promise<{ head: string; branch: string } | undefined> {
  const result = await git(cwd, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"])
  const [head = "", name = "", ...rest] = result.stdout.trim().split("\n")
  if (result.code !== 0 || rest.length > 0 || !OBJECT_ID_PATTERN.test(head)) {
    return undefined
  }
  if (name === "HEAD") {
    return { head, branch: "" }
  }
  if (!name.startsWith(BRANCH_REF_PREFIX)) {
    return undefined
  }
  return { head, branch: name.slice(BRANCH_REF_PREFIX.length) }
}

/** Read the checked-out branch name; detached HEAD yields an empty string. */
const currentBranch = (cwd: string) =>
  gitOk(cwd, ["branch", "--show-current"]).then((out) => out.trim())

interface RepositoryRootOptions {
  /** Propagate an inconclusive lookup, such as a broken repository configuration. */
  strict?: boolean
  timeoutMs?: number
}

/** Git uses the same fatal exit for failed discovery and other errors. */
const GIT_FATAL_EXIT = 128
const NO_REPOSITORY = `fatal: not a git repository (or any of the parent directories): ${GIT_ENTRY}`
const NO_WORK_TREE = "fatal: this operation must be run in a work tree"
const FILESYSTEM_BOUNDARY =
  /^fatal: not a git repository \(or any parent up to mount point \/[^\n]*\)\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/u

/** The root probe has no distinct absence exit. Require its exact diagnostic and, for an exhausted ancestor search, no Git entry. */
async function noRepositoryWorkTree(cwd: string, result: RunResult): Promise<boolean> {
  if (result.code !== GIT_FATAL_EXIT || result.stdout !== "") {
    return false
  }
  const diagnostic = result.stderr.trimEnd()
  if (diagnostic === NO_WORK_TREE || FILESYSTEM_BOUNDARY.test(diagnostic)) {
    return true
  }
  return diagnostic === NO_REPOSITORY && (await nearestGitEntry(cwd)) === undefined
}

/**
 * The checkout root containing `cwd`, or undefined outside a work tree (including
 * inside a `.git` directory or a bare repository).
 * @throws {Error} When Git itself cannot run in `cwd`, or when strict discovery fails to resolve it.
 */
async function tryRepositoryRoot(
  cwd: string,
  options: RepositoryRootOptions = {},
): Promise<string | undefined> {
  const args = ["rev-parse", "--show-toplevel"]
  const result = await git(cwd, args, { cLocale: options.strict, timeoutMs: options.timeoutMs })
  const root = result.stdout.trim()
  if (result.code === 0 && root !== "") {
    return root
  }
  if (options.strict && !(await noRepositoryWorkTree(cwd, result))) {
    throw exitFailure(args, cwd, result)
  }
  return undefined
}

/**
 * Resolve an invoking directory to its checkout root, refusing non-repositories.
 * @throws {Error} `refused: <cwd> is not a git repository` outside a work tree.
 */
async function repositoryRoot(cwd: string): Promise<string> {
  const root = await tryRepositoryRoot(cwd)
  if (root === undefined) {
    throw new Error(`refused: ${cwd} is not a git repository`)
  }
  return root
}

/**
 * The checkout that owns a directory's factory state: the main working tree that owns its shared Git directory (see
 * mainWorktreeOf). A linked worktree (a factory task or integration checkout under `.makina/factory/<slug>/wt`)
 * resolves to that tree; a shared directory that names no owner is refused, never answered by the linked checkout.
 * A failed `--git-common-dir` query is Git's own failure, reported before any resolution runs.
 * @throws {Error} The `--git-common-dir` failure with Git's own diagnostics when Git cannot
 * run in `cwd`, including outside any repository; `refused: <cwd> is not a git repository`
 * when Git answers but the directory has no work tree (inside a `.git` directory or a bare repository); a refusal
 * naming the shared directory when no main working tree owns it.
 */
async function owningCheckoutRoot(cwd: string): Promise<string> {
  const { common, sharing } = await commonDirectoryRead(cwd)
  const owner = await mainWorktreeOf(cwd, common, sharing)
  if (owner !== undefined) {
    return owner
  }
  await repositoryRoot(cwd)
  throw unownedCommonDirectory(cwd, common)
}

/**
 * The shared Git directory of the repository containing `cwd` together with its main working tree. The
 * `--git-common-dir` query runs once and the owner is resolved by {@link mainWorktreeOf}, never the checkout `cwd`
 * is in, which may be a linked worktree.
 * @throws {Error} The `--git-common-dir` failure with Git's own diagnostics, including outside a work tree;
 * a refusal when no main working tree owns the shared Git directory.
 */
async function commonDirectoryAndOwner(
  cwd: string,
): Promise<{ readonly common: string; readonly owner: string }> {
  const { common, sharing } = await commonDirectoryRead(cwd)
  const owner = await mainWorktreeOf(cwd, common, sharing)
  if (owner === undefined) {
    throw unownedCommonDirectory(cwd, common)
  }
  return { common, owner }
}

/**
 * The main working tree that owns the shared Git directory `common`, resolved from `cwd` in order: `cwd` itself when
 * it is that tree, as `shared` (from {@link commonDirectoryRead}) already names it; else the tree `core.worktree` records, whatever the Git directory is named (a separate Git
 * directory); else the parent of a common directory named `.git`, accepted only when that parent is a work tree
 * whose own Git directory is `common`. Undefined when no source names an owner; callers refuse.
 * @throws {Error} When `core.worktree` is recorded but names no work tree of `common`.
 */
async function mainWorktreeOf(
  cwd: string,
  common: string,
  shared: string | undefined,
): Promise<string | undefined> {
  if (shared !== undefined) {
    return shared
  }
  const recorded = await recordedMainWorktree(cwd, common)
  if (recorded !== undefined) {
    return recorded
  }
  if (posix.basename(common) !== ".git") {
    return undefined
  }
  return mainWorkTreeSharing(posix.dirname(common), common)
}

/** The refusal for a checkout whose shared Git directory names no main working tree. */
function unownedCommonDirectory(cwd: string, common: string): Error {
  return new Error(
    asRefusal(`${cwd} has a separate Git directory ${common} that records no main working tree`),
  )
}

/**
 * The work tree `cwd` is when `cwd` is a main working tree whose own Git directory is `common`, which names it
 * even when the Git directory's parent is not that tree (a separate Git directory named `.git`). Undefined for a
 * linked worktree, whose Git directory lies under `common`.
 */
async function mainWorkTreeSharing(cwd: string, common: string): Promise<string | undefined> {
  const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"])
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    return undefined
  }
  const gitDir = await git(cwd, ["rev-parse", "--path-format=absolute", "--absolute-git-dir"])
  if (gitDir.code === 0 && gitDir.stdout.trim() === common) {
    return tryRepositoryRoot(cwd)
  }
  return undefined
}

/**
 * The queries of {@link COMMON_DIR_QUERY} and {@link mainWorkTreeSharing} in one Git invocation: the shared Git
 * directory, whether `cwd` is in a work tree, its own Git directory and its work tree, one per line.
 */
const CHECKOUT_IDENTITY_QUERY = [
  "rev-parse",
  "--path-format=absolute",
  "--git-common-dir",
  "--is-inside-work-tree",
  "--absolute-git-dir",
  "--show-toplevel",
]

/**
 * The shared Git directory of the repository containing `cwd`, and the work tree `cwd` is when it is the main working
 * tree sharing it, as {@link mainWorkTreeSharing} answers. One Git invocation answers both inside a work tree; anywhere
 * else, where that invocation fails, the reads run apart, so a failure reports exactly what it did before.
 * @throws {Error} The `--git-common-dir` failure with Git's own diagnostics.
 */
async function commonDirectoryRead(
  cwd: string,
): Promise<{ common: string; sharing: string | undefined }> {
  const identity = await git(cwd, CHECKOUT_IDENTITY_QUERY)
  const [common = "", inside, gitDir, root = "", ...rest] = identity.stdout.trim().split("\n")
  if (
    identity.code === 0 &&
    inside === "true" &&
    rest.length === 0 &&
    common !== "" &&
    root !== ""
  ) {
    let sharing: string | undefined
    if (gitDir === common) {
      sharing = root
    }
    return { common, sharing }
  }
  const result = await git(cwd, COMMON_DIR_QUERY)
  if (result.code !== 0) {
    throw exitFailure(COMMON_DIR_QUERY, cwd, result)
  }
  const shared = result.stdout.trim()
  return { common: shared, sharing: await mainWorkTreeSharing(cwd, shared) }
}

/** The key Git reads for a separate Git directory's main working tree. */
const CORE_WORKTREE_KEY = "core.worktree"

/**
 * The main working tree a shared Git directory records in `core.worktree`, or undefined when it records none. Git's
 * worktree listing names the Git directory itself for such a repository, so this key is the only Git data naming
 * the tree. The recorded tree is accepted only when it is a work tree whose shared Git directory is `common`.
 * @throws {Error} `refused:` when the recorded path is not a work tree of `common`.
 */
async function recordedMainWorktree(cwd: string, common: string): Promise<string | undefined> {
  const recorded = await git(cwd, ["config", "--path", "--get", CORE_WORKTREE_KEY])
  if (recorded.code === GIT_CONFIG_UNSET_EXIT_CODE) {
    return undefined
  }
  if (recorded.code !== 0) {
    throw exitFailure(["config", "--path", "--get", CORE_WORKTREE_KEY], cwd, recorded)
  }
  const candidate = posix.resolve(common, recorded.stdout.trim())
  const owner = await tryRepositoryRoot(candidate)
  if (owner === undefined || (await git(owner, COMMON_DIR_QUERY)).stdout.trim() !== common) {
    throw new Error(
      asRefusal(
        `${candidate} is recorded as the main working tree of ${common}, but is not a work tree of it`,
      ),
    )
  }
  return owner
}

/** `git config --get` reports an unset key with this exit code. */
const GIT_CONFIG_UNSET_EXIT_CODE = 1

/** `git merge-base --is-ancestor` reports a definite "not an ancestor" with this exit code. */
const NOT_ANCESTOR_EXIT_CODE = 1

/**
 * Test Git ancestry without hiding failures: exit 0 is true, exit 1 is false,
 * and any other exit (for example a missing or invalid object) throws with
 * Git's diagnostics so callers still fail closed.
 * @throws {Error} When Git cannot decide ancestry.
 */
async function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
  options: Pick<GitOptions, "committedParents"> = {},
): Promise<boolean> {
  const args = ["merge-base", "--is-ancestor", ancestor, descendant]
  const result = await git(cwd, args, options)
  if (result.code === 0) {
    return true
  }
  if (result.code === NOT_ANCESTOR_EXIT_CODE) {
    return false
  }
  throw exitFailure(args, cwd, result)
}

/** A full Git object ID in either the SHA-1 (40 hex) or SHA-256 (64 hex) object format. */
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

/** `git rev-parse --verify --quiet` reports a definite "names no object" with this exit code. */
const NO_SUCH_OBJECT_EXIT_CODE = 1

/**
 * The object id `rev` names in `cwd`, or undefined when Git answers that it names no object.
 * @throws {Error} With Git's diagnostics when Git fails otherwise, such as on a corrupt object.
 */
async function resolveRevision(
  cwd: string,
  rev: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const args = ["rev-parse", "--verify", "--quiet", rev]
  const result = await git(cwd, args, { signal })
  if (result.code === 0) {
    return result.stdout.trim()
  }
  if (result.code === NO_SUCH_OBJECT_EXIT_CODE) {
    return undefined
  }
  throw exitFailure(args, cwd, result)
}

/**
 * Test a local branch reference, not a remote-tracking branch or tag.
 * @throws {Error} When Git cannot tell, as {@link resolveRevision} does.
 */
async function branchExists(cwd: string, branch: string, signal?: AbortSignal): Promise<boolean> {
  return (await resolveRevision(cwd, `${BRANCH_REF_PREFIX}${branch}`, signal)) !== undefined
}

/** What `for-each-ref` prints of a reference: its commit and its full name. */
const HEAD_FIELDS = ["objectname", "refname"].map((field) => `%(${field})`).join(" ")

/**
 * The commit of each local branch under `refs/heads/<prefix>` in one Git query, or undefined when
 * Git cannot list them so callers can fall back per branch and surface any per-reference failure.
 */
async function branchHeads(
  cwd: string,
  prefix: string,
): Promise<ReadonlyMap<string, string> | undefined> {
  const result = await git(cwd, [
    "for-each-ref",
    `--format=${HEAD_FIELDS}`,
    `${BRANCH_REF_PREFIX}${prefix}`,
  ])
  if (result.code !== 0) {
    return undefined
  }
  return new Map(
    result.stdout.split("\n").flatMap((line): [string, string][] => {
      const [oid = "", ref = ""] = line.trim().split(" ")
      if (!ref.startsWith(BRANCH_REF_PREFIX)) {
        return []
      }
      return [[ref.slice(BRANCH_REF_PREFIX.length), oid]]
    }),
  )
}

/**
 * Local branches under `refs/heads/<prefix>` in one Git query, or undefined when Git cannot list
 * them so callers can fall back per branch and surface any per-reference failure.
 */
async function existingBranches(
  cwd: string,
  prefix: string,
): Promise<ReadonlySet<string> | undefined> {
  const result = await git(cwd, [
    "for-each-ref",
    "--format=%(refname)",
    `${BRANCH_REF_PREFIX}${prefix}`,
  ])
  if (result.code !== 0) {
    return undefined
  }
  return new Set(
    result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(BRANCH_REF_PREFIX))
      .map((line) => line.slice(BRANCH_REF_PREFIX.length)),
  )
}

/**
 * Resolve a local branch to its commit by its full `refs/heads/` name, never by
 * short name: Git resolves an ambiguous short name to a same-named tag first, so
 * a tag could otherwise silently stand in for the branch.
 * @throws {Error} Naming the branch when it is missing or does not name a commit.
 */
async function branchHead(cwd: string, branch: string): Promise<string> {
  const ref = `${BRANCH_REF_PREFIX}${branch}`
  const result = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
  const oid = result.stdout.trim()
  if (result.code === 0 && OBJECT_ID_PATTERN.test(oid)) {
    return oid
  }
  const refusal = [`refused: no local branch ${ref} in ${cwd}`, result.stderr.trim()]
  throw new Error(refusal.filter(Boolean).join(": "))
}

/**
 * Whether `dir` has `expected.branch` checked out, at commit `expected.head`
 * when given, with a clean status ({@link statusClean}). The read-only queries
 * run in sequence and stop at the first mismatch; a failing query rejects.
 */
async function checkoutAt(
  dir: string,
  expected: { branch: string; head?: string },
): Promise<boolean> {
  if ((await currentBranch(dir)) !== expected.branch) {
    return false
  }
  if (expected.head !== undefined && (await revParse(dir, "HEAD")) !== expected.head) {
    return false
  }
  return statusClean(dir)
}

export type { RepositoryRootOptions }
export {
  BRANCH_REF_PREFIX,
  branchExists,
  branchHead,
  branchHeads,
  checkoutAt,
  commonDirectoryAndOwner,
  currentBranch,
  existingBranches,
  GIT_CONFIG_UNSET_EXIT_CODE,
  gitCommonDir,
  headAndBranch,
  isAncestor,
  OBJECT_ID_PATTERN,
  owningCheckoutRoot,
  repositoryRoot,
  resolveRevision,
  revParse,
  tryRepositoryRoot,
}
