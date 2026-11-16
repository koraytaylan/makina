import { ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process"
import { homedir } from "node:os"
import process from "node:process"
import type { Readable, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import { errorMessage } from "./errorMessage.ts"
import { BASH_PROGRAM, executionEnvironment } from "./execution.ts"
import { withoutGitOverrides } from "./gitProcess.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { loginPathVariables } from "./loginPath.ts"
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
 * removed, so Git inside the gate acts on `workdir`. Scratch space is always
 * cleaned up.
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
}

/** {@link runShell} with its options as one object, so a live observer can be passed. */
async function runShellWith(
  workdir: string,
  command: string,
  { signal, timeoutMs = DEFAULT_GATE_TIMEOUT_MS, onOutput }: ShellCommandOptions = {},
): Promise<ShellResult> {
  if (signal?.aborted) {
    return { code: INTERRUPTED_EXIT_CODE, output: "gate interrupted" }
  }
  if (!isGateTimeout(timeoutMs)) {
    throw new Error(`gate timeout ${GATE_TIMEOUT_RULE}`)
  }
  const environment = await executionEnvironment(workdir)
  try {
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
 * inherited Git repository overrides are still removed. The caller owns the protocol, the group
 * reaping and the exit, and a synchronous spawn refusal throws to that caller.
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
    env: withoutGitOverrides(options.env),
  })
}

/** The `PATH` overlay for gates and role shells; see {@link loginPathVariables}. */
function executionPathVariables(): Promise<Record<string, string>> {
  return loginPathVariables(gitOverrideFreeEnvironment(), (command, timeoutMs) =>
    executeShell(homedir(), command, { variables: {}, timeoutMs }).then(({ output }) => output),
  )
}

/** This process's environment without inherited Git repository, index and pathspec overrides. */
const gitOverrideFreeEnvironment = (
  environment: HostEnvironment = hostEnvironment(),
): NodeJS.ProcessEnv => withoutGitOverrides(environment)
function executeShell(
  workdir: string,
  command: string,
  options: {
    variables: Record<string, string>
    signal?: AbortSignal
    timeoutMs: number
    /** Each decoded chunk of stdout or stderr as it arrives, for a live view; display only. */
    onOutput?: (text: string) => void
  },
): Promise<ShellResult> {
  const { variables, signal, timeoutMs, onOutput } = options
  return new Promise((resolve) => {
    const child = spawnOrFailure(workdir, command, variables)
    // Nothing was started, so there is no group to reap, deadline to arm or stream to drain.
    if (!(child instanceof ChildProcess)) {
      resolve(child)
      return
    }
    const output = new BoundedOutput()
    const diagnostics: string[] = []
    let reason: StopReason | undefined
    let exited: ExitStatus = { code: null, exitSignal: null }
    let drain: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const group = groupReaper(child.pid, diagnostics)
    const timer = setTimeout(() => stop("timeout"), timeoutMs)
    const finish = (result: ShellResult): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      clearTimeout(drain)
      signal?.removeEventListener("abort", cancel)
      resolve(result)
    }
    const report = (status: ExitStatus): void =>
      finish(shellResult({ ...status, reason, timeoutMs, diagnostics, text: output.text() }))
    // Only an escaped descendant can still hold the pipes once the grace expires.
    const forceSettle = (): void => {
      diagnostics.push(ESCAPED_DESCENDANT_DIAGNOSTIC)
      child.stdout.destroy()
      child.stderr.destroy()
      report(exited)
    }
    const armDrain = (): void => {
      drain ??= setTimeout(forceSettle, STOP_DRAIN_GRACE_MS)
    }
    function stop(cause: StopReason): void {
      reason = firstStopReason(reason, cause)
      group.reap()
      armDrain()
    }
    const cancel = (): void => stop("interrupt")
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) {
      cancel()
    }
    captureOutput(child, output, () => stop("overflow"), onOutput)
    child.once("error", (error) => finish(spawnFailure(error.message)))
    // Bash has exited: reap leftover group members, then let "close" drain the pipes.
    child.once("exit", (code, exitSignal) => {
      exited = { code, exitSignal }
      clearTimeout(timer)
      group.reapFinal()
      armDrain()
    })
    child.once("close", (code, exitSignal) => report({ code, exitSignal }))
  })
}

/**
 * Start Bash in its own process group. Inherited repository, index and pathspec
 * overrides are removed, since they would redirect any Git the gate runs away from
 * `workdir`, beyond what checkout snapshots can observe.
 */
function spawnGate(
  workdir: string,
  command: string,
  variables: Record<string, string>,
): ChildProcessByStdio<null, Readable, Readable> {
  return spawn(BASH_PROGRAM, ["-c", command], {
    cwd: workdir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...gitOverrideFreeEnvironment(), ...variables },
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
): { reap: () => void; reapFinal: () => void } {
  let final = false
  const reap = (): void => {
    if (final) {
      return
    }
    let failure: string | undefined
    if (pid) {
      failure = signalProcessGroup(pid, "SIGKILL")
    } else {
      failure = undefined
    }
    if (failure) {
      diagnostics.push(`gate process group could not be terminated: ${failure}`)
    }
  }
  return {
    reap,
    reapFinal: () => {
      reap()
      final = true
    },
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
/**
 * Delivers `signal` to a process group; an already-empty group is success. Never throws, because
 * it runs from timer, abort and exit callbacks; returns the failure message instead.
 */
function signalProcessGroup(pid: number, signal: NodeJS.Signals): string | undefined {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      return errorMessage(error)
    }
  }
  return undefined
}

export {
  executionPathVariables,
  GATE_TIMEOUT_RULE,
  isGateTimeout,
  runShell,
  runShellWith,
  signalProcessGroup,
  spawnRoleProcess,
}
