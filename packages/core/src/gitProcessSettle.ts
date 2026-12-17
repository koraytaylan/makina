/** How one Git process is fed and ended: its standard input, its deadline and its exit status. */
import type { Writable } from "node:stream"
import { journalFailure } from "./journal.ts"
import { signalProcessGroup } from "./processGroup.ts"

/**
 * How long a successful exit waits for standard input's own completion events;
 * Git exits 0 only after reading what it needs, so this only bounds notification.
 */
const INPUT_SETTLE_GRACE_MS = 1000
/** Grace window between `SIGTERM` and `SIGKILL` when reaping a timed-out or orphaned Git process group. */
const KILL_ESCALATION_MS = 1000

/**
 * Give a cancelled Git process time to release its locks. As soon as the leader exits,
 * kill any remaining group members and retire the timer before the pid can be reused.
 */
function groupReaper(child: { readonly pid?: number }): {
  reap: () => void
  finish: () => void
} {
  let finished = false
  let escalate: NodeJS.Timeout | undefined
  const signal = (kind: NodeJS.Signals): void => {
    if (child.pid === undefined) {
      return
    }
    const failure = signalProcessGroup(child.pid, kind)
    if (failure !== undefined) {
      journalFailure(`Git process group ${child.pid} could not receive ${kind}`, failure)
    }
  }
  const finish = (): void => {
    if (!finished) {
      finished = true
      clearTimeout(escalate)
      signal("SIGKILL")
    }
  }
  const reap = (): void => {
    if (finished || escalate !== undefined) {
      return
    }
    signal("SIGTERM")
    escalate = setTimeout(() => signal("SIGKILL"), KILL_ESCALATION_MS)
    escalate.unref()
  }
  return { reap, finish }
}

/** Progress of the input written to one Git process. */
interface InputFeed {
  /** Settles once the write finished, failed or closed, or after {@link INPUT_SETTLE_GRACE_MS}. */
  settled: Promise<void>
  error: () => NodeJS.ErrnoException | undefined
  /** The write is unfinished and the pipe remains open. */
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
  // Bun can close the pipe without emitting EPIPE when Git exits before reading it.
  // Only this runner owns stdin, and it destroys the stream after classifying the exit.
  return { settled, error: () => failure, pending: () => !(stdin.writableFinished || stdin.closed) }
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
 * Classify a reaped Git process: timeouts and aborts fail before exit-code inspection, numeric exits
 * classify normally unless input failed behind 0, and non-timeout signals throw.
 */
function exitStatus(outcome: {
  command: string
  cwd: string
  code: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  timeoutMs?: number
  aborted?: boolean
  abortReason?: unknown
  inputError?: NodeJS.ErrnoException
  /** Input was supplied but its write had not finished when Git exited. */
  inputPending: boolean
}): number {
  const {
    command,
    cwd,
    code,
    signal,
    timedOut,
    timeoutMs,
    aborted,
    abortReason,
    inputError,
    inputPending,
  } = outcome
  if (timedOut) {
    throw new Error(`${command} timed out after ${timeoutMs}ms in ${cwd}`)
  }
  if (aborted) {
    if (abortReason instanceof Error) {
      throw abortReason
    }
    throw new Error(`${command} aborted in ${cwd}`)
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

export { exitStatus, feedInput, groupReaper, killAfter }
