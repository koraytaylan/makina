import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { type FileHandle, open, rm, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, posix } from "node:path"
import type { Writable } from "node:stream"
import { asRefusal } from "./errorMessage.ts"
import { executionEnvironment, removeBuildDirectory } from "./execution.ts"
import { PRIVATE_FILE_MODE } from "./fsPath.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { noop } from "./noop.ts"
import { createSerializer, forEachSequentially } from "./sequential.ts"

const STATUS_PATH_OFFSET = 3
const MAX_GIT_BUFFER_BYTES = 67_108_864
/** Repository-relative directory holding Makina's local settings and runtime state. */
const MAKINA_DIR = ".makina"
/** Repository-relative path of the gitignored, machine-local factory settings file. */
const LOCAL_FACTORY_SETTINGS = `${MAKINA_DIR}/factory.toml`
/**
 * Repository-relative directory of host-owned run state (locks, checkpoints,
 * activity, stop markers), as Git pathspecs and ignore rules spell it.
 */
const FACTORY_STATE_PATH = `${MAKINA_DIR}/factory`
/** A full Git object ID in either the SHA-1 (40 hex) or SHA-256 (64 hex) object format. */
const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
/**
 * Disables every repository hook for one host-owned Git command: a pre-commit,
 * prepare-commit-msg or commit-msg hook could otherwise rewrite reviewed content
 * or the approval subject after the host validated them, and a post-checkout hook
 * on a host worktree registration could run repository-controlled code in or
 * write byproducts into the new checkout.
 */
const WITHOUT_HOOKS = ["-c", "core.hooksPath=/dev/null"] as const
/** Abbreviated object id length used when naming commits in logs, reports and refusals. */
const SHORT_OID_LENGTH = 10

/** Abbreviate an object id to {@link SHORT_OID_LENGTH} characters for human-readable evidence. */
const shortOid = (oid: string): string => oid.slice(0, SHORT_OID_LENGTH)

/**
 * Exit status of `git merge-base` when the revisions share no common ancestor (with
 * no output); every other non-zero exit is a genuine failure.
 */
const NO_MERGE_BASE_EXIT_CODE = 1

/** Exit status of `git merge-tree --write-tree` when the merge completes with conflicts. */
const MERGE_TREE_CONFLICT_EXIT_CODE = 1

/** Captured process exit and output; invocation failures are rejected separately. */
interface RunResult {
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
function withoutGitOverrides(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment = { ...env }
  for (const name of INHERITED_GIT_OVERRIDES) {
    delete environment[name]
  }
  return environment
}

/** Git's switch for optional locks, such as the index refresh a status takes. */
const OPTIONAL_LOCKS_VARIABLE = "GIT_OPTIONAL_LOCKS"

/**
 * The environment of the host's own Git calls: the process environment minus
 * {@link INHERITED_GIT_OVERRIDES}, read per call, with optional locks disabled,
 * so a concurrent read such as `git status` never takes `index.lock` to refresh
 * stat data and fails a host commit (or the user's) in the same checkout.
 */
const gitEnvironment = (environment: HostEnvironment = hostEnvironment()): NodeJS.ProcessEnv => ({
  ...withoutGitOverrides(environment),
  [OPTIONAL_LOCKS_VARIABLE]: "0",
})

/** Optional per-invocation Git process inputs. */
interface GitOptions {
  /** Text written to Git's standard input, which is then closed. */
  input?: string
  /** Kill Git after this many milliseconds; absent leaves the invocation unbounded. */
  timeoutMs?: number
}

/**
 * Run `git <args>` in `cwd`; non-zero exits are results, not exceptions.
 * Output is captured in unlinked private files rather than pipes and the call
 * settles on the reaped exit, so a lost pipe end-of-file notification (observed
 * from Bun's child-process layer after Git had exited) can neither hang it nor
 * truncate its output. `options.input` is streamed to standard input, so no
 * scratch file is needed; Git exiting before reading all of it (EPIPE) is not an
 * error, because its exit status decides, but any other input write failure, or
 * input still undelivered, behind a successful exit is, since Git may then have
 * acted on truncated input.
 * @throws {Error} Naming the arguments and `cwd` when Git cannot run or is killed,
 * its output exceeds the buffer, it exceeds `options.timeoutMs`, or a successful
 * exit could not read its input; the original error is kept as `cause` where one exists.
 */
async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<RunResult> {
  const command = `git ${args.join(" ")}`
  const files = await acquireAll([outputFile(), outputFile()], (file) => file.close())
  try {
    const [stdout, stderr] = files
    const code = await runGit({ cwd, args, command, options, stdout: stdout.fd, stderr: stderr.fd })
    const [out, err] = await Promise.all(files.map((file) => readOutput(file, command, cwd)))
    return { code, stdout: out, stderr: err }
  } finally {
    await Promise.allSettled(files.map((file) => file.close()))
  }
}

/**
 * Await every concurrent acquisition; when any rejects, release each one that
 * succeeded (tolerating release failures) and rethrow the first rejection in input
 * order, so a partial acquisition never leaks a resource until garbage collection.
 * @throws {unknown} The first rejected acquisition's reason, after releasing the rest.
 */
async function acquireAll<T>(
  acquisitions: readonly Promise<T>[],
  release: (value: T) => Promise<unknown>,
): Promise<T[]> {
  const settled = await Promise.allSettled(acquisitions)
  const failure = settled.find((result) => result.status === "rejected")
  if (failure === undefined) {
    return settled.map((result) => (result as PromiseFulfilledResult<T>).value)
  }
  await Promise.allSettled(
    settled.flatMap((result) => {
      if (result.status === "fulfilled") {
        return [release(result.value)]
      }
      return []
    }),
  )
  throw failure.reason
}

/**
 * A private read-write file for one Git output stream, unlinked at once so it
 * leaves nothing behind even if the host dies mid-call.
 */
async function outputFile(): Promise<FileHandle> {
  const path = join(tmpdir(), `makina-git-${randomUUID()}`)
  const file = await open(path, "wx+", PRIVATE_FILE_MODE)
  try {
    await unlink(path)
  } catch (error) {
    await file.close()
    throw error
  }
  return file
}

/**
 * Read a finished Git output file from its start (Git advanced the shared
 * offset), refusing output larger than {@link MAX_GIT_BUFFER_BYTES}.
 */
async function readOutput(file: FileHandle, command: string, cwd: string): Promise<string> {
  const { size } = await file.stat()
  if (size > MAX_GIT_BUFFER_BYTES) {
    throw new Error(`${command} failed in ${cwd}: output exceeds ${MAX_GIT_BUFFER_BYTES} bytes`)
  }
  const buffer = Buffer.alloc(size)
  return buffer.toString("utf8", 0, await readInto(file, buffer, 0))
}

/** Fill `buffer` from `file` at `offset` onward; returns the bytes read before end of file. */
async function readInto(file: FileHandle, buffer: Buffer, offset: number): Promise<number> {
  if (offset >= buffer.length) {
    return offset
  }
  const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
  if (bytesRead === 0) {
    return offset
  }
  return readInto(file, buffer, offset + bytesRead)
}

/** One Git process launch whose output goes to already-open files. */
interface GitLaunch {
  cwd: string
  args: string[]
  command: string
  options: GitOptions
  stdout: number
  stderr: number
}

/**
 * How long a successful exit waits for standard input's own completion events;
 * Git exits 0 only after reading what it needs, so this only bounds notification.
 */
const INPUT_SETTLE_GRACE_MS = 1000

/** Spawn Git and resolve its numeric exit status once the process is reaped. */
function runGit(launch: GitLaunch): Promise<number> {
  const { cwd, args, command, options, stdout, stderr } = launch
  const child = spawn("git", args, {
    cwd,
    env: gitEnvironment(),
    stdio: ["pipe", stdout, stderr],
  })
  const { stdin } = child
  if (!stdin) {
    child.kill()
    return Promise.reject(new Error(`${command} failed in ${cwd}: no standard input pipe`))
  }
  const input = feedInput(stdin, options.input)
  const deadline = killAfter(child, options.timeoutMs)
  return new Promise<number>((resolve, reject) => {
    child.once("error", (error) =>
      reject(new Error(`${command} failed in ${cwd}: ${error.message}`, { cause: error })),
    )
    child.once("exit", (code, signal) => {
      input.settled.then(() => {
        try {
          resolve(
            exitStatus({
              command,
              cwd,
              code,
              signal,
              timedOut: deadline.expired(),
              timeoutMs: options.timeoutMs,
              inputError: input.error(),
              inputPending: input.pending(),
            }),
          )
        } catch (error) {
          reject(error)
        }
      })
    })
  }).finally(() => {
    deadline.cancel()
    stdin.destroy()
  })
}

/** Progress of the input written to one Git process. */
interface InputFeed {
  /** Settles once the write finished, failed or closed, or after {@link INPUT_SETTLE_GRACE_MS}. */
  settled: Promise<void>
  error: () => NodeJS.ErrnoException | undefined
  /** Input was supplied but its write has not finished. */
  pending: () => boolean
}

/**
 * Write `input` to Git's standard input and close it. Without input, standard
 * input stays open as before: a command that would wait for it is bounded only
 * by its timeout rather than silently reading an empty stream.
 */
function feedInput(stdin: Writable, input: string | undefined): InputFeed {
  let failure: NodeJS.ErrnoException | undefined
  stdin.on("error", (error: NodeJS.ErrnoException) => {
    failure ??= error
  })
  if (input === undefined) {
    return { settled: Promise.resolve(), error: () => failure, pending: () => false }
  }
  const settled = new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(grace)
      resolve()
    }
    const grace = setTimeout(done, INPUT_SETTLE_GRACE_MS)
    stdin.once("finish", done)
    stdin.once("error", done)
    stdin.once("close", done)
  })
  stdin.end(input)
  return { settled, error: () => failure, pending: () => !stdin.writableFinished }
}

/** Kill `child` after `timeoutMs`, if bounded, remembering whether the deadline fired. */
function killAfter(
  child: { kill: () => boolean },
  timeoutMs: number | undefined,
): { expired: () => boolean; cancel: () => void } {
  let expired = false
  let timer: NodeJS.Timeout | undefined
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      expired = true
      child.kill()
    }, timeoutMs)
  }
  return { expired: () => expired, cancel: () => clearTimeout(timer) }
}

/**
 * Classify a reaped Git process: a numeric exit is the result unless a
 * successful exit hides an input failure; a kill is the timeout when the host
 * killed it, and any other signal a failure.
 */
function exitStatus(outcome: {
  command: string
  cwd: string
  code: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  timeoutMs?: number
  inputError?: NodeJS.ErrnoException
  /** Input was supplied but its write had not finished when Git exited. */
  inputPending: boolean
}): number {
  const { command, cwd, code, signal, timedOut, timeoutMs, inputError, inputPending } = outcome
  if (code === null) {
    if (timedOut) {
      throw new Error(`${command} timed out after ${timeoutMs}ms in ${cwd}`)
    }
    throw new Error(`${command} failed in ${cwd}: terminated by ${signal ?? "an unknown signal"}`)
  }
  if (code !== 0) {
    return code
  }
  if (inputError && inputError.code !== "EPIPE") {
    throw new Error(`${command} could not read its input in ${cwd}: ${inputError.message}`, {
      cause: inputError,
    })
  }
  if (inputPending && !inputError) {
    throw new Error(`${command} could not read its input in ${cwd}: input was not delivered`)
  }
  return code
}

/**
 * Describe a completed Git invocation's failing exit by its arguments and directory,
 * with Git's stderr, else its stdout, else the exit code, so the reason is never blank.
 */
function exitFailure(args: string[], cwd: string, result: RunResult): Error {
  const reason = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
  return new Error(`git ${args.join(" ")} failed in ${cwd}: ${reason}`)
}

/** Run Git and return stdout, throwing with captured diagnostics on a non-zero exit. */
async function gitOk(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const result = await git(cwd, args, options)
  if (result.code !== 0) {
    throw exitFailure(args, cwd, result)
  }
  return result.stdout
}

/**
 * Create a commit object for `tree` without touching any ref, index or working tree.
 * @param parents Parent commits in order; the first is the first parent.
 * @returns The new commit's object ID.
 */
async function commitTree(
  cwd: string,
  tree: string,
  parents: readonly string[],
  message: string,
): Promise<string> {
  const parentArgs = parents.flatMap((parent) => ["-p", parent])
  return (await gitOk(cwd, ["commit-tree", tree, ...parentArgs, "-m", message])).trim()
}

/**
 * Merge `left` and `right` into a tree without moving any ref, index or checkout,
 * parsing NUL-separated output so conflicted paths stay verbatim.
 * @throws {Error} Git's diagnostics unless the merge completed with a valid tree ID.
 */
async function mergeTree(
  cwd: string,
  left: string,
  right: string,
): Promise<{ code: number; tree: string; conflicts: string[] }> {
  const args = ["merge-tree", "--write-tree", "--name-only", "-z", left, right]
  const result = await git(cwd, args)
  const [tree = "", ...fields] = result.stdout.split("\0")
  // Git also exits with the conflict status for an unresolvable revision, printing no tree.
  const merged = result.code === 0 || result.code === MERGE_TREE_CONFLICT_EXIT_CODE
  if (!(merged && OBJECT_ID_PATTERN.test(tree))) {
    throw exitFailure(args, cwd, result)
  }
  const end = fields.indexOf("")
  let choice: string[]
  if (end === -1) {
    choice = fields
  } else {
    choice = fields.slice(0, end)
  }
  return { code: result.code, tree, conflicts: choice }
}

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

/** Read the checked-out branch name; detached HEAD yields an empty string. */
const currentBranch = (cwd: string) =>
  gitOk(cwd, ["branch", "--show-current"]).then((out) => out.trim())

/**
 * The checkout root containing `cwd`, or undefined outside a work tree (including
 * inside a `.git` directory or a bare repository), in one Git invocation.
 * @throws {Error} When Git itself cannot run in `cwd`.
 */
async function tryRepositoryRoot(cwd: string): Promise<string | undefined> {
  const result = await git(cwd, ["rev-parse", "--show-toplevel"])
  const root = result.stdout.trim()
  if (result.code === 0 && root !== "") {
    return root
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
  const result = await git(cwd, COMMON_DIR_QUERY)
  if (result.code !== 0) {
    throw exitFailure(COMMON_DIR_QUERY, cwd, result)
  }
  const common = result.stdout.trim()
  const owner = await mainWorktreeOf(cwd, common)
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
  const result = await git(cwd, COMMON_DIR_QUERY)
  if (result.code !== 0) {
    throw exitFailure(COMMON_DIR_QUERY, cwd, result)
  }
  const common = result.stdout.trim()
  const owner = await mainWorktreeOf(cwd, common)
  if (owner === undefined) {
    throw unownedCommonDirectory(cwd, common)
  }
  return { common, owner }
}

/**
 * The main working tree that owns the shared Git directory `common`, resolved from `cwd` in order: `cwd` itself when
 * it is that tree; else the tree `core.worktree` records, whatever the Git directory is named (a separate Git
 * directory); else the parent of a common directory named `.git`, accepted only when that parent is a work tree
 * whose own Git directory is `common`. Undefined when no source names an owner; callers refuse.
 * @throws {Error} When `core.worktree` is recorded but names no work tree of `common`.
 */
async function mainWorktreeOf(cwd: string, common: string): Promise<string | undefined> {
  const shared = await mainWorkTreeSharing(cwd, common)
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
async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  const args = ["merge-base", "--is-ancestor", ancestor, descendant]
  const result = await git(cwd, args)
  if (result.code === 0) {
    return true
  }
  if (result.code === NOT_ANCESTOR_EXIT_CODE) {
    return false
  }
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
async function gitOkWithInput(
  cwd: string,
  args: string[],
  input: string,
  timeoutMs = INPUT_REQUEST_TIMEOUT_MS,
): Promise<string> {
  return (await gitOk(cwd, args, { input, timeoutMs })).trim()
}

/** Write `text` to the object database as a blob and return its object ID. */
function writeBlob(cwd: string, text: string): Promise<string> {
  return gitOkWithInput(cwd, ["hash-object", "-w", "--stdin"], text)
}

/**
 * The content of `path` at `rev`, or `undefined` when that tree has no such
 * entry. Absence is read from `ls-tree` listing nothing, never from a failing
 * `show`, so a bad revision, corrupt object or timeout still throws.
 * @throws {Error} When either Git command fails.
 */
async function showIfPresent(cwd: string, rev: string, path: string): Promise<string | undefined> {
  if (!(await gitOk(cwd, ["ls-tree", rev, "--", path])).trim()) {
    return undefined
  }
  return gitOk(cwd, ["show", `${rev}:${path}`])
}

/** Tree entry modes of a tracked regular file, executable or not. */
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"])

/** One `git ls-tree` entry; `size` is the blob's byte size when listed with sizes. */
interface TreeEntry {
  mode: string
  type: string
  oid: string
  path: string
  size?: number
}

/** Separator of an `ls-tree` entry's metadata fields; `-l` pads the size column. */
const TREE_ENTRY_FIELD_SEPARATOR = / +/u

/**
 * List `tree`'s entries under `paths` (all when empty), NUL-delimited so every
 * path stays literal; `recursive` descends into subtrees and `sizes` adds each
 * blob's byte size.
 * @throws {Error} When Git fails or prints an entry that is not `mode type oid[ size]<TAB>path`.
 */
async function treeEntries(
  cwd: string,
  tree: string,
  options: { recursive?: boolean; sizes?: boolean; paths?: readonly string[] } = {},
): Promise<TreeEntry[]> {
  const args = ["ls-tree", "-z"]
  if (options.recursive) {
    args.push("-r")
  }
  if (options.sizes) {
    args.push("-l")
  }
  const listing = await gitOk(cwd, [...args, tree, "--", ...(options.paths ?? [])])
  return listing
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf("\t")
      const [mode, type, oid, size] = entry.slice(0, separator).split(TREE_ENTRY_FIELD_SEPARATOR)
      const sized = options.sizes === true && type === "blob"
      const bytes = Number(size)
      if (separator < 0 || !mode || !type || !oid || (sized && !Number.isSafeInteger(bytes))) {
        throw new Error(`unreadable tree entry in ${tree}: ${entry}`)
      }
      const listed: TreeEntry = { mode, type, oid, path: entry.slice(separator + 1) }
      if (sized) {
        listed.size = bytes
      }
      return listed
    })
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

/** The destination path of every record in a `git status --porcelain=v1 -z` listing, in listing order. */
function porcelainPaths(output: string): string[] {
  return porcelainEntries(output).flatMap(({ paths }) => paths.slice(0, 1))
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
  if (paths.every((path) => path === LOCAL_FACTORY_SETTINGS)) {
    return true
  }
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
async function statusClean(cwd: string): Promise<boolean> {
  const out = await gitOk(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
  return porcelainEntries(out).every(hostLocalState)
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

/** The object id `rev` names in `cwd`, or undefined when it names no object. */
async function resolveRevision(cwd: string, rev: string): Promise<string | undefined> {
  const result = await git(cwd, ["rev-parse", "--verify", "--quiet", rev])
  if (result.code === 0) {
    return result.stdout.trim()
  }
  return undefined
}

/** Test a local branch reference, not a remote-tracking branch or tag. */
async function branchExists(cwd: string, branch: string): Promise<boolean> {
  return (await resolveRevision(cwd, `refs/heads/${branch}`)) !== undefined
}

/**
 * Resolve a local branch to its commit by its full `refs/heads/` name, never by
 * short name: Git resolves an ambiguous short name to a same-named tag first, so
 * a tag could otherwise silently stand in for the branch.
 * @throws {Error} Naming the branch when it is missing or does not name a commit.
 */
async function branchHead(cwd: string, branch: string): Promise<string> {
  const ref = `refs/heads/${branch}`
  const result = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
  const oid = result.stdout.trim()
  if (result.code === 0 && OBJECT_ID_PATTERN.test(oid)) {
    return oid
  }
  const refusal = [`refused: no local branch ${ref} in ${cwd}`, result.stderr.trim()]
  throw new Error(refusal.filter(Boolean).join(": "))
}

/** Tool-generated lockfile names omitted from model diffs, not from host verification. */
const LOCKFILES: readonly string[] = [
  "Cargo.lock",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
]

/** Whether a repository path names a lockfile the review diff omits. */
function isLockfile(path: string): boolean {
  return LOCKFILES.includes(posix.basename(path))
}

/** Host-collected diff with tool lockfile hunks omitted. */
async function diffOmittingLockfiles(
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
  if (out.endsWith("\n")) {
    return out.slice(0, -1)
  }
  return out
}

/** Merge exit diagnostics plus unresolved paths for host-managed conflict resolution. */
interface MergeResult extends RunResult {
  conflicts: string[]
}

/** Merge without fast-forwarding; report conflicts without aborting or resolving the merge. */
async function mergeBranch(cwd: string, branch: string, message?: string): Promise<MergeResult> {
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
 * scratch file can be left behind; return the new HEAD OID. With `withoutHooks`
 * every repository hook is disabled, for host commits whose tree must be exactly
 * the tree the host already proved (a task review snapshot after its gates, a
 * plan's completion records after acceptance): a pre-commit, prepare-commit-msg
 * or commit-msg hook could otherwise rewrite that content after validation.
 */
async function commitAll(
  cwd: string,
  message: string,
  options: { withoutHooks?: boolean } = {},
): Promise<string> {
  await gitOk(cwd, ["add", "-A"])
  let hookOptions: readonly string[] = []
  if (options.withoutHooks) {
    hookOptions = WITHOUT_HOOKS
  }
  let commitMessage = `${message}\n`
  if (message.endsWith("\n")) {
    commitMessage = message
  }
  await gitOk(cwd, [...hookOptions, "commit", "-F", "-"], {
    input: commitMessage,
  })
  return revParse(cwd, "HEAD")
}

/**
 * Paths a `git diff --name-only` invocation with the extra `args` names, read
 * NUL-delimited and untrimmed so quoted, whitespace-bearing or newline-bearing
 * filenames stay literal rather than in Git's display form.
 */
async function diffNameOnly(cwd: string, args: readonly string[]): Promise<string[]> {
  return (await gitOk(cwd, ["diff", "--name-only", "-z", ...args])).split("\0").filter(Boolean)
}

/**
 * Every path with an uncommitted change in the checkout, untracked files included,
 * read NUL-delimited so no path is quoted, split or renamed by Git's porcelain output.
 */
async function uncommittedPaths(cwd: string): Promise<string[]> {
  const status = await gitOk(cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
  ])
  return status
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(STATUS_PATH_OFFSET))
}

/** Whether the index holds any change under `path` relative to `HEAD`. */
async function hasStagedChanges(cwd: string, path: string): Promise<boolean> {
  return (await gitOk(cwd, ["diff", "--cached", "--name-only", "--", path])).trim() !== ""
}

/** Read unmerged paths using NUL delimiters so unusual filenames remain intact. */
function unresolvedPaths(cwd: string): Promise<string[]> {
  return diffNameOnly(cwd, ["--diff-filter=U"])
}

/**
 * List a checkout's changed paths as porcelain v1 status lines (untracked files
 * included, renames split into deletion and addition), sorted by UTF-16 code
 * units so the listing, and any failure fingerprint built from it, is
 * locale-independent.
 */
async function changedPathListing(worktree: string): Promise<string[]> {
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

/** The NUL-separated porcelain worktree listing of the repository containing `cwd`. */
function listWorktrees(cwd: string): Promise<string> {
  return gitOk(cwd, ["worktree", "list", "--porcelain", "-z"])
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
 * Run `work` in a detached, host-owned disposable checkout. Checkout hooks are
 * disabled so they cannot provision dependencies and hide a missing approved
 * setup route. Registration and the cleanup run through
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
    await serializedWorktree(() =>
      gitOk(root, [...WITHOUT_HOOKS, "worktree", "add", "--detach", directory, ref]),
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
  if (attached) {
    steps.unshift([
      "remove worktree",
      () => gitOk(root, ["worktree", "remove", "--force", directory]),
    ])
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

export type { CleanupFailure, CleanupStep, TreeEntry }
export {
  acquireAll,
  branchExists,
  branchHead,
  changedPathListing,
  checkoutAt,
  commitAll,
  commitTree,
  commonDirectoryAndOwner,
  currentBranch,
  diffNameOnly,
  diffOmittingLockfiles,
  exitFailure,
  FACTORY_STATE_PATH,
  GIT_CONFIG_UNSET_EXIT_CODE,
  git,
  gitCommonDir,
  gitOk,
  gitOkWithInput,
  hasStagedChanges,
  isAncestor,
  isLockfile,
  LOCAL_FACTORY_SETTINGS,
  listWorktrees,
  MAKINA_DIR,
  mergeBranch,
  mergeTree,
  NO_MERGE_BASE_EXIT_CODE,
  OBJECT_ID_PATTERN,
  owningCheckoutRoot,
  parseWorktreeListing,
  parseWorktreeRecord,
  porcelainPaths,
  REGULAR_FILE_MODES,
  repositoryRoot,
  resolveRevision,
  revParse,
  runCleanupSteps,
  serializedWorktree,
  shortOid,
  showIfPresent,
  statusClean,
  treeEntries,
  tryRepositoryRoot,
  uncommittedPaths,
  WITHOUT_HOOKS,
  WORKTREE_RECORD_SEPARATOR,
  withDisposableScratchCheckout,
  withDisposableWorktree,
  withoutGitOverrides,
  writeBlob,
}
