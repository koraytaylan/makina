import { execFile } from "node:child_process"
import { rm } from "node:fs/promises"
import process from "node:process"
import { noop } from "./noop.ts"
import { forEachSequentially } from "./sequential.ts"

const MAX_GIT_BUFFER_BYTES = 67_108_864
/** Repository-relative path of the gitignored, machine-local factory settings file. */
export const LOCAL_FACTORY_SETTINGS = ".makina/factory.toml"
/**
 * Repository-relative directory of host-owned run state (locks, checkpoints,
 * activity, stop markers), as Git pathspecs and ignore rules spell it.
 */
export const FACTORY_STATE_PATH = ".makina/factory"
/** A full Git object ID in either the SHA-1 (40 hex) or SHA-256 (64 hex) object format. */
export const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

/** Captured process exit and output; invocation failures are rejected separately. */
export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * Inherited variables that relocate the repository, index or object store; a host
 * started from a Git hook or wrapper must not redirect operations away from `cwd`.
 */
const REPOSITORY_LOCATING_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
] as const

/** The process environment minus repository-locating variables, read per call. */
function gitEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env }
  for (const name of REPOSITORY_LOCATING_VARIABLES) delete environment[name]
  return environment
}

/** Optional per-invocation Git process inputs. */
export interface GitOptions {
  /** Text written to Git's standard input, which is then closed. */
  input?: string
}

/**
 * Run `git <args>` in `cwd`; non-zero exits are results, not exceptions.
 * `options.input` is streamed to standard input, so no scratch file is needed.
 * @throws {Error} Naming the arguments and `cwd` when Git cannot run or its output
 * exceeds the buffer; the original error is kept as `cause`.
 */
export function git(cwd: string, args: string[], options: GitOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      { cwd, env: gitEnvironment(), maxBuffer: MAX_GIT_BUFFER_BYTES },
      (error, stdout, stderr) => {
        const code: unknown = error?.code
        if (!error) {
          resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) })
        } else if (typeof code === "number") {
          resolve({ code, stdout: String(stdout), stderr: String(stderr) })
        } else {
          reject(
            new Error(`git ${args.join(" ")} failed in ${cwd}: ${error.message}`, { cause: error }),
          )
        }
      },
    )
    if (options.input !== undefined) {
      // Git may exit before draining stdin (EPIPE); its exit status is the authoritative result.
      child.stdin?.on("error", () => undefined)
      child.stdin?.end(options.input)
    }
  })
}

/** Run Git and return stdout, throwing with captured diagnostics on a non-zero exit. */
export async function gitOk(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<string> {
  const result = await git(cwd, args, options)
  if (result.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd}: ${result.stderr.trim() || result.stdout.trim()}`,
    )
  }
  return result.stdout
}

/** Resolve a Git reference to its trimmed revision output, refusing unresolved references. */
export const revParse = (cwd: string, ref: string) =>
  gitOk(cwd, ["rev-parse", ref]).then((out) => out.trim())

/** Read the checked-out branch name; detached HEAD yields an empty string. */
export const currentBranch = (cwd: string) =>
  gitOk(cwd, ["branch", "--show-current"]).then((out) => out.trim())

/** True when `cwd` sits inside a git repository. */
export async function isGitRepo(cwd: string): Promise<boolean> {
  const result = await git(cwd, ["rev-parse", "--is-inside-work-tree"])
  return result.code === 0 && result.stdout.trim() === "true"
}

/** Resolve an invoking directory to its checkout root, refusing non-repositories. */
export async function repositoryRoot(cwd: string): Promise<string> {
  if (!(await isGitRepo(cwd))) throw new Error(`refused: ${cwd} is not a git repository`)
  return (await gitOk(cwd, ["rev-parse", "--show-toplevel"])).trim()
}

/** Porcelain v1 status codes whose `-z` record carries a second (source) path. */
const RENAME_OR_COPY_PATTERN = /[RC]/u
/** Width of the `XY` status code on a porcelain v1 status record. */
const STATUS_CODE_LENGTH = 2
/** Width of the `XY ` prefix on a porcelain v1 status record. */
const STATUS_PREFIX_LENGTH = 3

/** Porcelain v1 status code of an untracked path. */
const UNTRACKED_CODE = "??"

/** One `git status --porcelain=v1 -z` record: its `XY` code and the paths it carries. */
interface PorcelainEntry {
  code: string
  paths: string[]
}

/**
 * Parse `git status --porcelain=v1 -z` into each record's code and paths, verbatim:
 * a rename or copy record lists its destination and then its source path.
 */
function porcelainEntries(output: string): PorcelainEntry[] {
  // Every record and source path is NUL-terminated, so the final field is empty.
  const fields = output.split("\0").slice(0, -1)
  const entries: PorcelainEntry[] = []
  let index = 0
  while (index < fields.length) {
    const field = fields[index] ?? ""
    const code = field.slice(0, STATUS_CODE_LENGTH)
    const paths = [field.slice(STATUS_PREFIX_LENGTH)]
    index += 1
    if (RENAME_OR_COPY_PATTERN.test(code)) {
      paths.push(fields[index] ?? "")
      index += 1
    }
    entries.push({ code, paths })
  }
  return entries
}

/**
 * Whether a status record is host-local state rather than a change: the exact
 * root `.makina/factory.toml` settings file, or an untracked file under the
 * root host run-state directory. The host commits ignore rules for both on its
 * first run, after which Git hides them in every checkout; exempting them here
 * keeps a plan's own run lock, taken before admission, from dirtying a
 * repository that has not run Makina yet. Tracked run-state changes, renames
 * and look-alike or nested paths still count as changes.
 */
function hostLocalState({ code, paths }: PorcelainEntry): boolean {
  if (paths.every((path) => path === LOCAL_FACTORY_SETTINGS)) return true
  return (
    code === UNTRACKED_CODE &&
    paths.length === 1 &&
    (paths[0] ?? "").startsWith(`${FACTORY_STATE_PATH}/`)
  )
}

/**
 * Require no staged, unstaged, or untracked changes; host-local settings and
 * untracked host run state never dirty the tree (see {@link hostLocalState}).
 * Untracked files are listed individually, so an unignored settings file is not
 * hidden behind a collapsed `.makina/` directory entry.
 */
export async function statusClean(cwd: string): Promise<boolean> {
  const out = await gitOk(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
  return porcelainEntries(out).every(hostLocalState)
}

/** Test a local branch reference, not a remote-tracking branch or tag. */
export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  const result = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])
  return result.code === 0
}

/** Tool-generated lockfile names omitted from model diffs, not from host verification. */
export const LOCKFILES: readonly string[] = [
  "Cargo.lock",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
]

/** Host-collected diff with tool lockfile hunks omitted. */
export async function diffOmittingLockfiles(
  cwd: string,
  base: string,
  head: string,
  omittedPaths: string[] = [],
): Promise<string> {
  const exclusions = LOCKFILES.flatMap((lock) => [`:(exclude)${lock}`, `:(exclude)**/${lock}`])
  const out = await gitOk(cwd, [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    `${base}..${head}`,
    "--",
    ".",
    ...exclusions,
    ...omittedPaths.map((path) => `:(exclude,literal)${path}`),
  ])
  // Drop only Git's final newline: trailing blank context lines belong to the last hunk.
  return out.endsWith("\n") ? out.slice(0, -1) : out
}

/** Merge exit diagnostics plus unresolved paths for host-managed conflict resolution. */
interface MergeResult extends RunResult {
  conflicts: string[]
}

/** Merge without fast-forwarding; report conflicts without aborting or resolving the merge. */
export async function mergeBranch(
  cwd: string,
  branch: string,
  message?: string,
): Promise<MergeResult> {
  const args = ["merge", "--no-ff", branch]
  if (message) {
    args.push("-m", message)
  }
  const result = await git(cwd, args)
  if (result.code === 0) {
    return { ...result, conflicts: [] }
  }
  const conflicts = await unresolvedPaths(cwd)
  return { ...result, conflicts }
}

/**
 * Stage all changes and commit with the message read from standard input, so no
 * scratch file can be left behind; return the new HEAD OID.
 */
export async function commitAll(cwd: string, message: string): Promise<string> {
  await gitOk(cwd, ["add", "-A"])
  await gitOk(cwd, ["commit", "-F", "-"], {
    input: message.endsWith("\n") ? message : `${message}\n`,
  })
  return revParse(cwd, "HEAD")
}

/** Read unmerged paths using NUL delimiters so unusual filenames remain intact. */
export async function unresolvedPaths(cwd: string): Promise<string[]> {
  const output = await gitOk(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"])
  return output.split("\0").filter(Boolean)
}

let worktreeMutations: Promise<void> = Promise.resolve()

/**
 * Git worktree metadata is shared by every checkout of a repository: run each
 * registration or removal in series with all others in this process, so
 * factory, review, lifecycle and approval checkouts never race on it. A failed
 * step never blocks the queue.
 */
export function serializedWorktree<T>(work: () => Promise<T>): Promise<T> {
  const next = worktreeMutations.then(work, work)
  worktreeMutations = next.then(noop, noop)
  return next
}

/** One named, independently failing cleanup step. */
type CleanupStep = [string, () => Promise<unknown>]

/** Report one failed disposable-checkout cleanup step; cleanup never throws. */
export type CleanupFailure = (step: string, error: unknown) => void

/** Where a disposable checkout lives and how its cleanup failures are reported. */
export interface DisposableWorktree {
  /** Commit-ish to check out detached. */
  ref: string
  /** Unique path for the checkout; it is deleted on every exit. */
  directory: string
  /** Receives each failed cleanup step; cleanup itself never throws. */
  onCleanupFailure?: CleanupFailure
}

/**
 * Run `work` in a detached, host-owned disposable checkout. Checkout hooks are
 * disabled so they cannot provision dependencies and hide a missing approved
 * setup route. Registration and the cleanup run through
 * {@link serializedWorktree}; cleanup force-removes the worktree, deletes the
 * directory and prunes registration on every exit, including a failed add that
 * left a partial checkout or registration, and a failed step never replaces
 * the work's outcome.
 */
export async function withDisposableWorktree<T>(
  root: string,
  checkout: DisposableWorktree,
  work: (directory: string) => Promise<T>,
): Promise<T> {
  const { ref, directory, onCleanupFailure = noop } = checkout
  let attached = false
  try {
    await serializedWorktree(() =>
      gitOk(root, [
        "-c",
        "core.hooksPath=/dev/null",
        "worktree",
        "add",
        "--detach",
        directory,
        ref,
      ]),
    )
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
  const steps: CleanupStep[] = [
    ["delete checkout", () => rm(directory, { recursive: true, force: true })],
    ["prune worktrees", () => gitOk(root, ["worktree", "prune"])],
  ]
  if (attached)
    steps.unshift([
      "remove worktree",
      () => gitOk(root, ["worktree", "remove", "--force", directory]),
    ])
  await forEachSequentially(steps, async ([step, run]) => {
    await run().catch((error: unknown) => onCleanupFailure(step, error))
  })
}
