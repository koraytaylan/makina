import { execFile } from "node:child_process"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { executionEnvironment, removeBuildDirectory } from "./execution.ts"
import { noop } from "./noop.ts"
import { createSerializer, forEachSequentially } from "./sequential.ts"

const MAX_GIT_BUFFER_BYTES = 67_108_864
/** Repository-relative directory holding Makina's local settings and runtime state. */
export const MAKINA_DIR = ".makina"
/** Repository-relative path of the gitignored, machine-local factory settings file. */
export const LOCAL_FACTORY_SETTINGS = `${MAKINA_DIR}/factory.toml`
/**
 * Repository-relative directory of host-owned run state (locks, checkpoints,
 * activity, stop markers), as Git pathspecs and ignore rules spell it.
 */
export const FACTORY_STATE_PATH = `${MAKINA_DIR}/factory`
/** A full Git object ID in either the SHA-1 (40 hex) or SHA-256 (64 hex) object format. */
export const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
/** Abbreviated object id length used when naming commits in logs, reports and refusals. */
const SHORT_OID_LENGTH = 10

/** Abbreviate an object id to {@link SHORT_OID_LENGTH} characters for human-readable evidence. */
export const shortOid = (oid: string): string => oid.slice(0, SHORT_OID_LENGTH)

/**
 * Exit status of `git merge-base` when the revisions share no common ancestor (with
 * no output); every other non-zero exit is a genuine failure.
 */
export const NO_MERGE_BASE_EXIT_CODE = 1

/** Captured process exit and output; invocation failures are rejected separately. */
export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * Inherited variables that relocate the repository, index or object store, or that
 * change how pathspecs are read: a host started from a Git hook, editor or wrapper
 * must neither redirect operations away from `cwd` nor disable the `:(exclude)`
 * pathspec magic that keeps protected plan records and lockfiles out of review diffs.
 */
const INHERITED_GIT_OVERRIDES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
] as const

/**
 * A copy of `env` minus {@link INHERITED_GIT_OVERRIDES}, for every process the host
 * runs in a checkout (its own Git calls, gates and setup commands), so any Git it
 * starts operates on that checkout rather than an inherited repository or index.
 */
export function withoutGitOverrides(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment = { ...env }
  for (const name of INHERITED_GIT_OVERRIDES) delete environment[name]
  return environment
}

/** The process environment minus {@link INHERITED_GIT_OVERRIDES}, read per call. */
const gitEnvironment = (): NodeJS.ProcessEnv => withoutGitOverrides(process.env)

/** Optional per-invocation Git process inputs. */
export interface GitOptions {
  /** Text written to Git's standard input, which is then closed. */
  input?: string
  /** Kill Git after this many milliseconds; absent leaves the invocation unbounded. */
  timeoutMs?: number
}

/**
 * Run `git <args>` in `cwd`; non-zero exits are results, not exceptions.
 * `options.input` is streamed to standard input, so no scratch file is needed;
 * Git exiting before reading all of it (EPIPE) is not an error, because its exit
 * status decides, but any other input write failure behind a successful exit is,
 * since Git may then have acted on truncated input.
 * @throws {Error} Naming the arguments and `cwd` when Git cannot run, its output
 * exceeds the buffer, it exceeds `options.timeoutMs`, or a successful exit could not
 * read its input; the original error is kept as `cause` where one exists.
 */
export function git(cwd: string, args: string[], options: GitOptions = {}): Promise<RunResult> {
  const { input, timeoutMs } = options
  const command = `git ${args.join(" ")}`
  return new Promise((resolve, reject) => {
    let inputError: NodeJS.ErrnoException | undefined
    const child = execFile(
      "git",
      args,
      {
        cwd,
        env: gitEnvironment(),
        maxBuffer: MAX_GIT_BUFFER_BYTES,
        ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
      },
      (error, stdout, stderr) => {
        const failure = invocationFailure(command, cwd, { error, inputError, timeoutMs })
        if (failure) {
          reject(failure)
          return
        }
        const code: unknown = error?.code
        resolve({
          code: typeof code === "number" ? code : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        })
      },
    )
    if (input !== undefined) {
      child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
        inputError = error
      })
      child.stdin?.end(input)
    }
  })
}

/**
 * Classify a Git invocation; undefined means its exit status is the result.
 * Numeric codes are exits; string codes are spawn or output-limit failures, and a
 * kill without either is the timeout.
 */
function invocationFailure(
  command: string,
  cwd: string,
  outcome: { error: Error | null; inputError?: NodeJS.ErrnoException; timeoutMs?: number },
): Error | undefined {
  const { error, inputError, timeoutMs } = outcome
  if (!error) {
    if (inputError && inputError.code !== "EPIPE") {
      return new Error(`${command} could not read its input in ${cwd}: ${inputError.message}`, {
        cause: inputError,
      })
    }
    return undefined
  }
  const { code, killed } = error as { killed?: boolean; code?: unknown }
  if (typeof code === "number") return undefined
  if (typeof code !== "string" && killed && timeoutMs !== undefined) {
    return new Error(`${command} timed out after ${timeoutMs}ms in ${cwd}`, { cause: error })
  }
  return new Error(`${command} failed in ${cwd}: ${error.message}`, { cause: error })
}

/**
 * Describe a completed Git invocation's failing exit by its arguments and directory,
 * with Git's stderr, else its stdout, else the exit code, so the reason is never blank.
 */
export function exitFailure(args: string[], cwd: string, result: RunResult): Error {
  const reason = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
  return new Error(`git ${args.join(" ")} failed in ${cwd}: ${reason}`)
}

/** Run Git and return stdout, throwing with captured diagnostics on a non-zero exit. */
export async function gitOk(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<string> {
  const result = await git(cwd, args, options)
  if (result.code !== 0) throw exitFailure(args, cwd, result)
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

/**
 * The checkout root containing `cwd`, or undefined outside a work tree (including
 * inside a `.git` directory or a bare repository), in one Git invocation.
 * @throws {Error} When Git itself cannot run in `cwd`.
 */
export async function tryRepositoryRoot(cwd: string): Promise<string | undefined> {
  const result = await git(cwd, ["rev-parse", "--show-toplevel"])
  const root = result.stdout.trim()
  return result.code === 0 && root !== "" ? root : undefined
}

/**
 * Resolve an invoking directory to its checkout root, refusing non-repositories.
 * @throws {Error} `refused: <cwd> is not a git repository` outside a work tree.
 */
export async function repositoryRoot(cwd: string): Promise<string> {
  const root = await tryRepositoryRoot(cwd)
  if (root === undefined) throw new Error(`refused: ${cwd} is not a git repository`)
  return root
}

/** `git merge-base --is-ancestor` reports a definite "not an ancestor" with this exit code. */
const NOT_ANCESTOR_EXIT_CODE = 1

/**
 * Test Git ancestry without hiding failures: exit 0 is true, exit 1 is false,
 * and any other exit (for example a missing or invalid object) throws with
 * Git's diagnostics so callers still fail closed.
 * @throws {Error} When Git cannot decide ancestry.
 */
export async function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const args = ["merge-base", "--is-ancestor", ancestor, descendant]
  const result = await git(cwd, args)
  if (result.code === 0) return true
  if (result.code === NOT_ANCESTOR_EXIT_CODE) return false
  throw exitFailure(args, cwd, result)
}

/** Default bound for a stdin-fed Git object or tree write. */
const INPUT_REQUEST_TIMEOUT_MS = 10_000

/**
 * Run Git with `input` on stdin and return trimmed stdout, bounded by `timeoutMs`
 * so object and tree writes stay finite; input handling and inherited Git override
 * stripping are exactly those of {@link git}.
 * @throws {Error} On a non-zero exit, timeout, unread input, oversized output or spawn failure.
 */
export async function gitOkWithInput(
  cwd: string,
  args: string[],
  input: string,
  timeoutMs = INPUT_REQUEST_TIMEOUT_MS,
): Promise<string> {
  return (await gitOk(cwd, args, { input, timeoutMs })).trim()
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
async function unresolvedPaths(cwd: string): Promise<string[]> {
  const output = await gitOk(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"])
  return output.split("\0").filter(Boolean)
}

/**
 * List a checkout's changed paths as porcelain v1 status lines (untracked files
 * included, renames split into deletion and addition), sorted by UTF-16 code
 * units so the listing, and any failure fingerprint built from it, is
 * locale-independent.
 */
export async function changedPathListing(worktree: string): Promise<string[]> {
  const status = await gitOk(worktree, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--no-renames",
  ])
  // Default ordering compares UTF-16 code units, so the listing is locale-independent.
  return status.split("\n").filter(Boolean).toSorted()
}

const worktreeQueue = createSerializer()

/**
 * Git worktree metadata is shared by every checkout of a repository: run each
 * registration or removal in series with all others in this process, so
 * factory, review, lifecycle and approval checkouts never race on it. A failed
 * step never blocks the queue.
 */
export function serializedWorktree<T>(work: () => Promise<T>): Promise<T> {
  return worktreeQueue(work)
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
export interface DisposableScratchCheckout {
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
export async function withDisposableScratchCheckout<T>(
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
