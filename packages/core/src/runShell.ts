import { ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process"
import { homedir } from "node:os"
import type { Readable, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import { errorMessage } from "./errorMessage.ts"
import { BASH_PROGRAM, executionEnvironment } from "./execution.ts"
import { withoutGitOverrides } from "./gitProcess.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { journalEvent } from "./journal.ts"
import { loginPathVariables } from "./loginPath.ts"
import { noop } from "./noop.ts"
import { signalProcessGroupAsync } from "./processGroup.ts"
import { BoundedOutput } from "./runShellOutput.ts"
import {
  type ExitStatus,
  firstStopReason,
  INTERRUPTED_EXIT_CODE,
  type ShellResult,
  SPAWN_ERROR_EXIT_CODE,
  type StopReason,
  shellResult,
} from "./runShellResult.ts"
import { withoutServiceSecrets } from "./serviceSecrets.ts"

const DEFAULT_GATE_TIMEOUT_MS = 3_600_000
const MAX_GATE_TIMEOUT_MS = 2_147_483_647
const GATE_TIMEOUT_RULE = `must be an integer from 1 to ${MAX_GATE_TIMEOUT_MS} milliseconds`
/** True for a gate timeout {@link GATE_TIMEOUT_RULE} states: at most the largest timer delay. */
function isGateTimeout(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_GATE_TIMEOUT_MS
  )
}
/**
 * Grace after Bash exits or the host stops a gate before the result settles without
 * waiting for "close": a descendant that left the process group (for example via
 * `setsid`) can hold the output pipes open indefinitely, so neither a deadline nor a
 * cancellation may depend on those pipes closing.
 */
const STOP_DRAIN_GRACE_MS = 1000
const ESCAPED_DESCENDANT_DIAGNOSTIC =
  "a descendant outside the gate's process group still held the output pipes; they were closed without waiting for it"

/**
 * Run a gate in Bash with combined, bounded stdout and stderr, each decoded as UTF-8
 * by its own streaming decoder so a scalar split across reads is never corrupted.
 * Output overflow and deadlines kill the process group and return code 124 with a
 * diagnostic line; explicit cancellation returns 130; an external signal kill returns
 * 128 + the signal number and names the signal; spawn failure returns code 127 rather
 * than rejecting. Each of those host- or signal-ended results is also flagged `terminated`.
 * When Bash exits, remaining members of its process group are reaped so background jobs
 * neither leak nor hold the output pipes open. Descendants that
 * leave the group (for example via `setsid`) escape this best-effort reaping, but they
 * can never hold the result open: within {@link STOP_DRAIN_GRACE_MS} of Bash exiting or
 * of a deadline, overflow or cancellation stop, the host closes its end of the pipes
 * and settles with a diagnostic naming the escaped descendant. Once Bash has exited,
 * its status is final: the deadline is disarmed and the reaped group is never
 * signalled again. Inherited Git repository, index and pathspec overrides are
 * removed, so Git inside the gate acts on `workdir`, and so are the variables the settings
 * name for a service's token or account. Scratch space is always cleaned up.
 */
function runShell(
  workdir: string,
  command: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_GATE_TIMEOUT_MS,
): Promise<ShellResult> {
  return runShellWith(workdir, command, { signal, timeoutMs })
}

/** A command's options beyond its directory and text, as {@link runShellWith} takes them. */
interface ShellCommandOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  /** Each decoded chunk of stdout or stderr as it arrives; display only, never a result. */
  readonly onOutput?: (text: string) => void
  /** The host-allocated scratch path for this command, for internal evidence identity. */
  readonly onScratch?: (path: string) => void
}

/** {@link runShell} with its options as one object, so a live observer can be passed. */
async function runShellWith(
  workdir: string,
  command: string,
  { signal, timeoutMs = DEFAULT_GATE_TIMEOUT_MS, onOutput, onScratch }: ShellCommandOptions = {},
): Promise<ShellResult> {
  if (signal?.aborted) {
    return { code: INTERRUPTED_EXIT_CODE, output: "gate interrupted" }
  }
  if (!isGateTimeout(timeoutMs)) {
    throw new Error(`gate timeout ${GATE_TIMEOUT_RULE}`)
  }
  const environment = await executionEnvironment(workdir)
  try {
    onScratch?.(environment.scratch)
    const variables = { ...environment.variables, ...(await executionPathVariables()) }
    if (signal?.aborted) {
      return { code: INTERRUPTED_EXIT_CODE, output: "gate interrupted" }
    }
    return await executeShell(workdir, command, {
      variables,
      signal,
      timeoutMs,
      onOutput,
    })
  } finally {
    await environment.dispose()
  }
}

/**
 * Start a role's headless process in its own process group, with piped stdin and stdout
 * for a caller that drives its stream protocol. `env` is the caller's complete role environment;
 * inherited Git repository overrides and the service secret variables are still removed. The
 * caller owns the protocol, the group reaping and the exit, and a synchronous spawn refusal
 * throws to that caller.
 */
function spawnRoleProcess(
  executable: string,
  args: readonly string[],
  options: { cwd: string; env: Readonly<Record<string, string>> },
): ChildProcessByStdio<Writable, Readable, Readable> {
  return spawn(executable, [...args], {
    cwd: options.cwd,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: withoutGitOverrides(withoutServiceSecrets(options.env)),
  })
}

/** The `PATH` overlay for gates and role shells; see {@link loginPathVariables}, which records its own probe. */
function executionPathVariables(): Promise<Record<string, string>> {
  return loginPathVariables(gitOverrideFreeEnvironment(), (command, timeoutMs) =>
    runShellProcess(homedir(), command, { variables: {}, timeoutMs }),
  )
}

/** This process's environment without inherited Git repository, index and pathspec overrides. */
const gitOverrideFreeEnvironment = (
  environment: HostEnvironment = hostEnvironment(),
): NodeJS.ProcessEnv => withoutGitOverrides(environment)
async function executeShell(
  workdir: string,
  command: string,
  options: ShellOptions,
): Promise<ShellResult> {
  const started = Date.now()
  const result = await runShellProcess(workdir, command, options)
  // The variables' names only: their values can hold a secret under any name.
  journalEvent("shell", {
    workdir,
    command,
    variables: Object.keys(options.variables),
    ms: Date.now() - started,
    ...result,
  })
  return result
}

interface ShellOptions {
  variables: Record<string, string>
  signal?: AbortSignal
  timeoutMs: number
  /** Each decoded chunk of stdout or stderr as it arrives, for a live view; display only. */
  onOutput?: (text: string) => void
}

function runShellProcess(
  workdir: string,
  command: string,
  options: ShellOptions,
): Promise<ShellResult> {
  const { variables, signal, timeoutMs, onOutput } = options
  return new Promise((resolve) => {
    const child = spawnOrFailure(workdir, command, variables)
    if (!(child instanceof ChildProcess)) {
      resolve(child)
      return
    }
    attachShellChild(child, { signal, timeoutMs, onOutput }, resolve)
  })
}

function wireShellLifecycle(
  child: ChildProcessByStdio<null, Readable, Readable>,
  state: {
    readonly signal: AbortSignal | undefined
    readonly timer: ReturnType<typeof setTimeout>
    readonly group: ReturnType<typeof groupReaper>
    readonly stop: (cause: StopReason) => void
    readonly armDrain: () => void
    readonly settleError: (message: string) => void
    readonly onExit: (status: ExitStatus) => void
    readonly onClose: (status: ExitStatus) => void
  },
): void {
  const { signal, timer, group, stop, armDrain, settleError, onExit, onClose } = state
  const cancel = (): void => stop("interrupt")
  signal?.addEventListener("abort", cancel, { once: true })
  if (signal?.aborted) {
    cancel()
  }
  child.once("error", (error) => {
    signal?.removeEventListener("abort", cancel)
    settleError(error.message)
  })
  child.once("exit", (code, exitSignal) => {
    clearTimeout(timer)
    group.reapFinal()
    onExit({ code, exitSignal })
    armDrain()
  })
  child.once("close", (code, exitSignal) => {
    signal?.removeEventListener("abort", cancel)
    onClose({ code, exitSignal })
  })
}

function attachShellChild(
  child: ChildProcessByStdio<null, Readable, Readable>,
  options: Pick<ShellOptions, "signal" | "timeoutMs" | "onOutput">,
  resolve: (result: ShellResult) => void,
): void {
  const { signal, timeoutMs, onOutput } = options
  const output = new BoundedOutput()
  const diagnostics: string[] = []
  let reason: StopReason | undefined
  let exited: ExitStatus = { code: null, exitSignal: null }
  let drain: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const group = groupReaper(child.pid, diagnostics)
  const timer = setTimeout(() => stop("timeout"), timeoutMs)
  const finish = async (result: ExitStatus): Promise<void> => {
    if (settled) {
      return
    }
    settled = true
    clearTimeout(timer)
    clearTimeout(drain)
    await group.settled()
    resolve(shellResult({ ...result, reason, timeoutMs, diagnostics, text: output.text() }))
  }
  const report = (status: ExitStatus): void => {
    finish(status).catch(noop)
  }
  const armDrain = (): void => {
    drain ??= setTimeout(() => {
      diagnostics.push(ESCAPED_DESCENDANT_DIAGNOSTIC)
      child.stdout.destroy()
      child.stderr.destroy()
      report(exited)
    }, STOP_DRAIN_GRACE_MS)
  }
  function stop(cause: StopReason): void {
    reason = firstStopReason(reason, cause)
    group.reap()
    armDrain()
  }
  captureOutput(child, output, () => stop("overflow"), onOutput)
  wireShellLifecycle(child, {
    signal,
    timer,
    group,
    stop,
    armDrain,
    settleError: (message) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      clearTimeout(drain)
      resolve(spawnFailure(message))
    },
    onExit: (status) => {
      exited = status
    },
    onClose: report,
  })
}

/**
 * Start Bash with pipefail so a successful output consumer cannot mask a failed check.
 * Inherited repository, index and pathspec
 * overrides are removed, since they would redirect any Git the gate runs away from
 * `workdir`, beyond what checkout snapshots can observe. The variables the settings name for a
 * service's token or account are removed too, so no gate command can read them.
 */
function spawnGate(
  workdir: string,
  command: string,
  variables: Record<string, string>,
): ChildProcessByStdio<null, Readable, Readable> {
  return spawn(BASH_PROGRAM, ["-o", "pipefail", "-c", command], {
    cwd: workdir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: withoutServiceSecrets({ ...gitOverrideFreeEnvironment(), ...variables }),
  })
}

/** The result of a gate that never started: the host, not Bash, supplies its status. */
function spawnFailure(message: string): ShellResult {
  return { code: SPAWN_ERROR_EXIT_CODE, output: message, terminated: true }
}

/**
 * Spawn the gate, or report a synchronous spawn refusal (for example a NUL byte
 * in the command, which Node rejects before any process exists) as exit
 * {@link SPAWN_ERROR_EXIT_CODE} like an asynchronous spawn `error`, so a bad gate
 * command fails its own proof instead of rejecting the whole gate run.
 */
function spawnOrFailure(
  workdir: string,
  command: string,
  variables: Record<string, string>,
): ChildProcessByStdio<null, Readable, Readable> | ShellResult {
  try {
    return spawnGate(workdir, command, variables)
  } catch (error) {
    return spawnFailure(errorMessage(error))
  }
}

/**
 * SIGKILL the gate's process group on demand, recording failures in `diagnostics`.
 * After `reapFinal` (Bash has exited and its group was reaped) further `reap` calls
 * do nothing, because the group's pid may since have been recycled.
 */
function groupReaper(
  pid: number | undefined,
  diagnostics: string[],
): { reap: () => void; reapFinal: () => void; settled: () => Promise<void> } {
  let final = false
  let pending: Promise<void> = Promise.resolve()
  const reap = (): void => {
    if (final || pid === undefined) {
      return
    }
    const run = signalProcessGroupAsync(pid, "SIGKILL").then((failure) => {
      if (failure) {
        diagnostics.push(`gate process group could not be terminated: ${failure}`)
      }
    })
    pending = pending.then(() => run)
  }
  return {
    reap,
    reapFinal: () => {
      reap()
      final = true
    },
    settled: () => pending,
  }
}

/** Feed both pipes into `output`, calling `overflow` whenever a chunk crosses its byte bound. */
function captureOutput(
  child: ChildProcessByStdio<null, Readable, Readable>,
  output: BoundedOutput,
  overflow: () => void,
  onOutput?: (text: string) => void,
): void {
  // A separate decoder per stream keeps the live text whole across split scalars; the bounded
  // capture above is what the result reports.
  const live = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") }
  const forward = (decoder: StringDecoder, chunk: Buffer): void => {
    if (onOutput) {
      onOutput(decoder.write(chunk))
    }
  }
  child.stdout.on("data", (chunk: Buffer) => {
    forward(live.stdout, chunk)
    if (output.add(output.stdout, chunk)) {
      overflow()
    }
  })
  child.stderr.on("data", (chunk: Buffer) => {
    forward(live.stderr, chunk)
    if (output.add(output.stderr, chunk)) {
      overflow()
    }
  })
}

export {
  DEFAULT_GATE_TIMEOUT_MS,
  executionPathVariables,
  GATE_TIMEOUT_RULE,
  isGateTimeout,
  runShell,
  runShellWith,
  spawnRoleProcess,
}
