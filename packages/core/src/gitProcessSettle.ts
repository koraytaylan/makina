/** How one Git process is fed and ended: its standard input, its deadline and its exit status. */
import process from "node:process"
import type { Writable } from "node:stream"
import { errorCode } from "./errorMessage.ts"

/**
 * How long a successful exit waits for standard input's own completion events;
 * Git exits 0 only after reading what it needs, so this only bounds notification.
 */
const INPUT_SETTLE_GRACE_MS = 1000
/** Grace window between `SIGTERM` and `SIGKILL` when reaping a timed-out or orphaned Git process group. */
const KILL_ESCALATION_MS = 1000

/** Signals the detached process group `-pid` when `pid` is defined, ignoring already-exited `ESRCH`. */
function signalProcessGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (pid === undefined) {
    return
  }
  try {
    process.kill(-pid, sig)
  } catch (error) {
    if (errorCode(error) !== "ESRCH") {
      try {
        process.kill(pid, sig)
      } catch {
        // Process already exited.
      }
    }
  }
}

/** Tracks one detached Git child's group reap so timeout/cleanup escalate safely to SIGKILL once. */
function groupReaper(child: { readonly pid?: number; kill: () => boolean }): {
  reap: () => void
  disarm: () => void
} {
  let reaped = false
  let escalate: NodeJS.Timeout | undefined
  const disarm = (): void => {
    clearTimeout(escalate)
  }
  const reap = (): void => {
    if (reaped) {
      return
    }
    reaped = true
    if (child.pid === undefined) {
      child.kill()
    } else {
      signalProcessGroup(child.pid, "SIGTERM")
      escalate = setTimeout(() => {
        signalProcessGroup(child.pid, "SIGKILL")
      }, KILL_ESCALATION_MS)
      escalate.unref()
    }
  }
  return { reap, disarm }
}

/** Progress of the input written to one Git process. */
interface InputFeed {
  /** Settles once the write finished, failed or closed, or after {@link INPUT_SETTLE_GRACE_MS}. */
  settled: Promise<void>
  error: () => NodeJS.ErrnoException | undefined
  /** Input was supplied but its write has not finished. */
  pending: () => boolean
}

/** Write `input` to Git's standard input and close it; a call without input has no pipe and nothing to feed. */
function feedInput(stdin: Writable | null, input: string | undefined): InputFeed {
  if (stdin === null || input === undefined) {
    return { settled: Promise.resolve(), error: () => undefined, pending: () => false }
  }
  let failure: NodeJS.ErrnoException | undefined
  stdin.on("error", (error: NodeJS.ErrnoException) => {
    failure ??= error
  })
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

/** Kill `reap` after `timeoutMs`, if bounded, remembering whether the deadline fired. */
function killAfter(
  reap: () => void,
  timeoutMs: number | undefined,
): { expired: () => boolean; cancel: () => void } {
  let expired = false
  let timer: NodeJS.Timeout | undefined
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      expired = true
      reap()
    }, timeoutMs)
  }
  return { expired: () => expired, cancel: () => clearTimeout(timer) }
}

/**
 * Classify a reaped Git process: timeouts fail before exit-code inspection, numeric exits classify
 * normally unless input failed behind 0, and non-timeout signals throw.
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
  if (timedOut) {
    throw new Error(`${command} timed out after ${timeoutMs}ms in ${cwd}`)
  }
  if (code === null) {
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

export { exitStatus, feedInput, groupReaper, killAfter, signalProcessGroup }
