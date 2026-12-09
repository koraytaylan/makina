/** How one Git process is fed and ended: its standard input, its deadline and its exit status. */
import type { Writable } from "node:stream"

/**
 * How long a successful exit waits for standard input's own completion events;
 * Git exits 0 only after reading what it needs, so this only bounds notification.
 */
const INPUT_SETTLE_GRACE_MS = 1000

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

export { exitStatus, feedInput, killAfter }
