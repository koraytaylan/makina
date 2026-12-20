import { isUtf8 } from "node:buffer"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { writeSync } from "node:fs"
import { type FileHandle, mkdir, open, unlink } from "node:fs/promises"
import { join } from "node:path"
import { errorCode } from "./errorMessage.ts"
import { cacheRoot } from "./execution.ts"
import {
  GIT_GRAFT_FILE_KEY,
  GIT_INDEX_FILE_KEY,
  GIT_NO_REPLACE_OBJECTS_KEY,
  GIT_OPTIONAL_LOCKS_KEY,
  GIT_REFLOG_ACTION_KEY,
  LC_ALL_KEY,
} from "./externalKeys.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "./fsPath.ts"
import {
  HOOK_LISTING,
  hookNames,
  type InFlightHookListing,
  inFlightHookListings,
  NO_MATCH_EXIT,
  recalledHookNames,
  rememberHookNames,
  withoutConfiguredHooks,
} from "./gitConfiguredHooks.ts"
import { refuseRedirectedGitDirectory } from "./gitDirectoryGuard.ts"
import { hostArguments } from "./gitHostArguments.ts"
import { exitStatus, feedInput, groupReaper, killAfter } from "./gitProcessSettle.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { noop } from "./noop.ts"

const MAX_GIT_BUFFER_BYTES = 67_108_864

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

/**
 * The environment of the host's own Git calls: the process environment minus
 * {@link INHERITED_GIT_OVERRIDES}, read per call, with optional locks disabled,
 * so a concurrent read such as `git status` never takes `index.lock` to refresh
 * stat data and fails a host commit (or the user's) in the same checkout.
 */
const gitEnvironment = (environment: HostEnvironment = hostEnvironment()): NodeJS.ProcessEnv => ({
  ...withoutGitOverrides(environment),
  [GIT_OPTIONAL_LOCKS_KEY]: "0",
})

/** The environment of one Git invocation, with its private index if it has one. */
function invocationEnvironment({
  indexFile,
  reflogAction,
  committedParents,
  cLocale,
}: GitOptions): NodeJS.ProcessEnv {
  const environment = gitEnvironment()
  if (reflogAction !== undefined) {
    environment[GIT_REFLOG_ACTION_KEY] = reflogAction
  }
  if (cLocale) {
    environment[LC_ALL_KEY] = "C"
  }
  if (indexFile !== undefined) {
    environment[GIT_INDEX_FILE_KEY] = indexFile
  }
  if (committedParents) {
    environment[GIT_GRAFT_FILE_KEY] = "/dev/null"
    environment[GIT_NO_REPLACE_OBJECTS_KEY] = "1"
  }
  return environment
}

/** Optional per-invocation Git process inputs. */
interface GitOptions {
  /** Identify this invocation in the reflog when judging whether a move is safe to undo. */
  reflogAction?: string
  /** Use Git's untranslated diagnostics when the caller distinguishes exact outcomes. */
  cLocale?: boolean
  /** Judge ancestry by the stored commits, ignoring local grafts and replacement refs. */
  committedParents?: boolean
  /** Text written to Git's standard input, which is then closed. */
  input?: string
  /** Kill Git after this many milliseconds; absent leaves the invocation unbounded. */
  timeoutMs?: number
  /** A private index for this invocation, so it never touches the checkout's own. */
  indexFile?: string
  /** Optional abort signal to cancel the Git invocation and reap its process group. */
  signal?: AbortSignal
  /** Require lossless stdout for path listings used to fingerprint the checkout. */
  requireUtf8?: boolean
}

/** The name every Git output file starts with for as long as it has a name. */
const GIT_OUTPUT_PREFIX = "makina-git-"

/**
 * The directory, under the Makina cache, in which Git output files are opened. A host killed between
 * opening one and unlinking it leaves the file there, which a load's sweep removes (journalSweep.ts).
 */
function gitOutputDirectory(): string {
  return join(cacheRoot(), "git-output")
}

const readyOutputDirs = new Map<string, Promise<void>>()

function ensureOutputDirectory(directory: string): Promise<void> {
  const existing = readyOutputDirs.get(directory)
  if (existing !== undefined) {
    return existing
  }
  const pending = mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE }).then(
    () => undefined,
    (error: unknown) => {
      if (readyOutputDirs.get(directory) === pending) {
        readyOutputDirs.delete(directory)
      }
      throw error
    },
  )
  readyOutputDirs.set(directory, pending)
  return pending
}

async function openOutputFile(directory: string, path: string): Promise<FileHandle> {
  await ensureOutputDirectory(directory)
  try {
    return await open(path, "wx+", PRIVATE_FILE_MODE)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error
    }
    readyOutputDirs.delete(directory)
    await ensureOutputDirectory(directory)
    return await open(path, "wx+", PRIVATE_FILE_MODE)
  }
}

/**
 * A private read-write file for one Git output stream, made under the Makina cache rather than the
 * system temporary directory and unlinked at once, so it leaves nothing behind unless the host dies
 * between the two.
 */
async function outputFile(): Promise<FileHandle> {
  const directory = gitOutputDirectory()
  const path = join(directory, `${GIT_OUTPUT_PREFIX}${randomUUID()}`)
  const file = await openOutputFile(directory, path)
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
async function readOutput(
  file: FileHandle,
  command: string,
  cwd: string,
  requireUtf8 = false,
): Promise<string> {
  const { size } = await file.stat()
  if (size > MAX_GIT_BUFFER_BYTES) {
    throw new Error(`${command} failed in ${cwd}: output exceeds ${MAX_GIT_BUFFER_BYTES} bytes`)
  }
  const buffer = Buffer.alloc(size)
  const bytes = buffer.subarray(0, await readInto(file, buffer, 0))
  if (requireUtf8 && !isUtf8(bytes)) {
    throw new Error(`Cannot fingerprint checkout ${cwd}: ${command} returned invalid UTF-8`)
  }
  return bytes.toString("utf8")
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
 * Spawn Git as the host runs it ({@link hostArguments}), whatever its arguments, and resolve its
 * numeric exit status once the process is reaped. No Git is started under a `.git` directory that
 * names another one as its own ({@link refuseRedirectedGitDirectory}), and none with a hook that
 * configuration defines enabled ({@link configuredHooks}); a call whose hooks cannot be listed is not
 * run and answers the listing's exit status. Standard input is a pipe only for a call
 * that has input to give; every other call reads a closed one, so no host Git process waits for input.
 */
async function runGit(launch: GitLaunch): Promise<number> {
  launch.options.signal?.throwIfAborted()
  await refuseRedirectedGitDirectory(launch.cwd)
  launch.options.signal?.throwIfAborted()
  const startedAt = Date.now()
  const hooks = await configuredHooks(launch)
  launch.options.signal?.throwIfAborted()
  if ("failure" in hooks) {
    const { code, stderr } = hooks.failure
    writeSync(launch.stderr, `${HOOKS_NOT_LISTED}${stderr.trim()}`)
    return code
  }
  let remainingMs = launch.options.timeoutMs
  if (launch.options.timeoutMs !== undefined) {
    remainingMs = launch.options.timeoutMs - (Date.now() - startedAt)
    if (remainingMs <= 0) {
      throw new Error(
        `${launch.command} timed out after ${launch.options.timeoutMs}ms in ${launch.cwd}`,
      )
    }
  }
  return await spawnGit(launch, hooks.names, remainingMs)
}

/** What a call that was not run says before the listing's own stderr. */
const HOOKS_NOT_LISTED = "its configured hooks could not be listed, so it was not run: "

/** Upper bound on a shared configured-hook probe so a wedged git config never leaks processes/FDs. */
const HOOK_LISTING_TIMEOUT_MS = 30_000

/**
 * The names of the hooks that the configuration Git reads where `launch` runs defines, which the process
 * is given disabled. They are listed before it starts, and remembered for HOOK_LISTING_TTL_MS: a hook
 * configured less than that before a host command may run once. A listing that cannot run or is cut
 * short fails as `launch` itself would. A listing Git answers with a failure is returned as that
 * failure, and no Git is started: the caller gets the listing's exit status under its own command.
 */
type HookListingResult = { names: readonly string[] } | { failure: RunResult }

/** Command label used for the deduplicated configured-hook probe shared across callers in one `cwd`. */
const HOOK_LISTING_COMMAND = "git config --get-regexp ^hooks\\."

async function listConfiguredHooks(
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<HookListingResult> {
  const files: FileHandle[] = []
  try {
    const stdout = await outputFile()
    files.push(stdout)
    const stderr = await outputFile()
    files.push(stderr)
    const listing = {
      cwd,
      args: [...HOOK_LISTING],
      command: HOOK_LISTING_COMMAND,
      options: { signal, timeoutMs },
    }
    const code = await spawnGit({ ...listing, stdout: stdout.fd, stderr: stderr.fd }, [])
    const [out, err] = await Promise.all(
      files.map((file) => readOutput(file, HOOK_LISTING_COMMAND, cwd)),
    )
    if (code !== 0 && !(code === NO_MATCH_EXIT && out === "")) {
      return { failure: { code, stdout: out, stderr: err } }
    }
    const names = hookNames(out)
    rememberHookNames(cwd, names, Date.now())
    return { names }
  } finally {
    await Promise.allSettled(files.map((file) => file.close()))
  }
}

function awaitHookListingWithTimeout(
  pending: Promise<HookListingResult>,
  launch: GitLaunch,
): Promise<HookListingResult> {
  const { timeoutMs, signal } = launch.options
  if (timeoutMs === undefined && signal === undefined) {
    return pending
  }
  return new Promise<HookListingResult>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error(`${launch.command} aborted in ${launch.cwd}`))
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort)
        reject(new Error(`${launch.command} timed out after ${timeoutMs}ms in ${launch.cwd}`))
      }, timeoutMs)
    }
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener("abort", onAbort, { once: true })
    }
    pending.then(
      (result) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        resolve(result)
      },
      (error: unknown) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

function asLaunchFailure(error: unknown, launch: GitLaunch): never {
  const prefix = `${HOOK_LISTING_COMMAND} failed in ${launch.cwd}: `
  if (error instanceof Error && error.message.startsWith(prefix)) {
    throw new Error(
      `${launch.command} failed in ${launch.cwd}: ${error.message.slice(prefix.length)}`,
      {
        cause: error.cause ?? error,
      },
    )
  }
  throw error
}

async function configuredHooks(launch: GitLaunch): Promise<HookListingResult> {
  const { cwd } = launch
  const recalled = recalledHookNames(cwd, Date.now())
  if (recalled !== undefined) {
    return { names: recalled }
  }
  const pendingMap = inFlightHookListings<HookListingResult>()
  let entry = pendingMap.get(cwd)
  if (entry === undefined) {
    const controller = new AbortController()
    const probeTimeoutMs = Math.max(HOOK_LISTING_TIMEOUT_MS, launch.options.timeoutMs ?? 0)
    const created: InFlightHookListing<HookListingResult> = {
      controller,
      waiters: 0,
      promise: Promise.resolve({ names: [] }),
    }
    const promise = listConfiguredHooks(cwd, controller.signal, probeTimeoutMs).finally(() => {
      if (pendingMap.get(cwd) === created) {
        pendingMap.delete(cwd)
      }
    })
    promise.catch(noop)
    Object.assign(created, { promise })
    pendingMap.set(cwd, created)
    entry = created
  }
  entry.waiters += 1
  try {
    return await awaitHookListingWithTimeout(entry.promise, launch).catch((error: unknown) =>
      asLaunchFailure(error, launch),
    )
  } finally {
    entry.waiters -= 1
    if (entry.waiters <= 0) {
      if (pendingMap.get(cwd) === entry) {
        pendingMap.delete(cwd)
      }
      entry.controller.abort(
        new Error(`${HOOK_LISTING_COMMAND} abandoned by all callers in ${cwd}`),
      )
    }
  }
}

function watchGitAbort(
  signal: AbortSignal | undefined,
  reap: () => void,
): { aborted: () => boolean; reason: () => unknown; dispose: () => void } {
  let isAborted = false
  let abortReason: unknown
  const onAbort = (): void => {
    isAborted = true
    abortReason = signal?.reason
    reap()
  }
  if (signal !== undefined) {
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener("abort", onAbort, { once: true })
    }
  }
  return {
    aborted: () => isAborted,
    reason: () => abortReason,
    dispose: () => signal?.removeEventListener("abort", onAbort),
  }
}

/** Enforce only the remaining budget while reporting the caller's full timeout on expiry. */
function spawnGit(
  launch: GitLaunch,
  disabledHooks: readonly string[],
  remainingMs = launch.options.timeoutMs,
): Promise<number> {
  const { cwd, args, command, options, stdout, stderr } = launch
  let standardInput: "ignore" | "pipe" = "ignore"
  if (options.input !== undefined) {
    standardInput = "pipe"
  }
  const child = spawn("git", hostArguments(args), {
    cwd,
    env: withoutConfiguredHooks(invocationEnvironment(options), disabledHooks),
    stdio: [standardInput, stdout, stderr],
    detached: true,
  })
  const reaper = groupReaper(child)
  const abortWatch = watchGitAbort(options.signal, reaper.reap)
  const { stdin } = child
  if (options.input !== undefined && !stdin) {
    abortWatch.dispose()
    reaper.finish()
    return Promise.reject(new Error(`${command} failed in ${cwd}: no standard input pipe`))
  }
  const input = feedInput(stdin, options.input)
  const deadline = killAfter(reaper.reap, remainingMs)
  return new Promise<number>((resolve, reject) => {
    child.once("error", (error) => {
      reaper.finish()
      reject(new Error(`${command} failed in ${cwd}: ${error.message}`, { cause: error }))
    })
    child.once("exit", (code, signal) => {
      reaper.finish()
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
              aborted: abortWatch.aborted(),
              abortReason: abortWatch.reason(),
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
    abortWatch.dispose()
    stdin?.destroy()
  })
}

/**
 * Describe a completed Git invocation's failing exit by its arguments and directory,
 * with Git's stderr, else its stdout, else the exit code, so the reason is never blank.
 */
function exitFailure(args: string[], cwd: string, result: RunResult): Error {
  const reason = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
  return new Error(`git ${args.join(" ")} failed in ${cwd}: ${reason}`)
}

export type { GitOptions, RunResult }
export {
  exitFailure,
  GIT_OUTPUT_PREFIX,
  gitOutputDirectory,
  outputFile,
  readOutput,
  runGit,
  withoutGitOverrides,
}
