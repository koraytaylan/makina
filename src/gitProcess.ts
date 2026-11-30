import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { open, readFile, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Writable } from "node:stream"
import { shellQuote } from "./execution.ts"
import { GIT_INDEX_FILE_KEY, GIT_OPTIONAL_LOCKS_KEY } from "./externalKeys.ts"
import { PRIVATE_FILE_MODE } from "./fsPath.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"

const MAX_GIT_BUFFER_BYTES = 67_108_864
/** The shell that runs Git with its output redirected to the files of one call. */
const SHELL_PROGRAM = "/bin/sh"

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
function invocationEnvironment({ indexFile }: GitOptions): NodeJS.ProcessEnv {
  if (indexFile === undefined) {
    return gitEnvironment()
  }
  return { ...gitEnvironment(), [GIT_INDEX_FILE_KEY]: indexFile }
}

/** Optional per-invocation Git process inputs. */
interface GitOptions {
  /** Text written to Git's standard input, which is then closed. */
  input?: string
  /** Kill Git after this many milliseconds; absent leaves the invocation unbounded. */
  timeoutMs?: number
  /** A private index for this invocation, so it never touches the checkout's own. */
  indexFile?: string
}

/**
 * A new private file for one Git output stream, returned by path and removed by the
 * caller once read (or on any failure), so it never outlives its call unless the host dies mid-call.
 */
async function outputFile(): Promise<string> {
  const path = join(tmpdir(), `makina-git-${randomUUID()}`)
  await (await open(path, "wx", PRIVATE_FILE_MODE)).close()
  return path
}

/**
 * Read a finished Git output file, refusing output larger than {@link MAX_GIT_BUFFER_BYTES}.
 */
async function readOutput(path: string, command: string, cwd: string): Promise<string> {
  const { size } = await stat(path)
  if (size > MAX_GIT_BUFFER_BYTES) {
    throw new Error(`${command} failed in ${cwd}: output exceeds ${MAX_GIT_BUFFER_BYTES} bytes`)
  }
  return readFile(path, "utf8")
}

/** One Git process launch whose output goes to files at the given paths. */
interface GitLaunch {
  cwd: string
  args: string[]
  command: string
  options: GitOptions
  stdout: string
  stderr: string
}

/**
 * How long a successful exit waits for standard input's own completion events;
 * Git exits 0 only after reading what it needs, so this only bounds notification.
 */
const INPUT_SETTLE_GRACE_MS = 1000

/**
 * Spawn Git and resolve its numeric exit status once the process is reaped. Git's output is
 * redirected to its files by the shell (`exec` makes Git the shell's process, so the exit
 * and any kill are Git's), not by passing file descriptors to `spawn`: Bun on macOS closes a
 * child's numeric stdio descriptors when the child is collected, which would close the next
 * call's output files.
 */
function runGit(launch: GitLaunch): Promise<number> {
  const { cwd, args, command, options, stdout, stderr } = launch
  const script = `exec git ${args.map(shellQuote).join(" ")} >${shellQuote(stdout)} 2>${shellQuote(stderr)}`
  const child = spawn(SHELL_PROGRAM, ["-c", script], {
    cwd,
    env: invocationEnvironment(options),
    stdio: ["pipe", "ignore", "ignore"],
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

export type { GitOptions, RunResult }
export { exitFailure, outputFile, readOutput, runGit, withoutGitOverrides }
