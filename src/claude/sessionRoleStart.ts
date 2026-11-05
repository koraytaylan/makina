/**
 * A role turn admitted while its process starts. The admission waits for the start (the hard-link check, the
 * spawn and the initialize handshake, each bounded on its own) for at most ADMISSION_START_WAIT_MS, well inside
 * the host's request deadline: a start that settles in that window is reported by the admission as before, and a
 * slower one keeps running behind the admitted turn, so it is never timed out and restarted. The turn's wait then
 * covers the start: it reports a failed start as an undelivered turn, which the core admits again (starting the
 * process again) exactly as it does when a start fails during the admission, and a start an interrupt cancelled as
 * an interrupted turn.
 */

import { errorMessage } from "../errorMessage.ts"
import { SessionInterruptedError } from "../sessionInterruptedError.ts"
import { HOST_REQUEST_TIMEOUT_MS, TURN_INTERRUPTED_MESSAGE } from "../sessions.ts"
import { SessionUndeliveredError } from "../sessionUndeliveredError.ts"
import { ensureProcess } from "./sessionRoleProcess.ts"
import type { ClaudeRoleRuntime, PendingStart, RoleSession } from "./sessionState.ts"
import { allEvents } from "./sessionTranscript.ts"

/** The parts the host's request deadline is split into; an admission waits for its start for one of them. */
const ADMISSION_DEADLINE_SHARES = 3

/**
 * The longest an admission waits for its role's process to start before it admits the turn as starting: a third
 * of the host's request deadline, so the admission always answers inside that deadline.
 */
const ADMISSION_START_WAIT_MS = HOST_REQUEST_TIMEOUT_MS / ADMISSION_DEADLINE_SHARES

/** What a role's turn is admitted with: its id and text, and the environment its process starts in. */
interface PendingTurn {
  readonly id: string
  readonly text: string
  readonly env: Readonly<Record<string, string>>
}

/**
 * Admits `turn` and starts the role's process behind it: once the process runs, the turn is sent and recorded as
 * an admission. A start that fails records its failure for the turn's wait; an abort (an interrupt, a close)
 * cancels the start, and the supervisor closes the process it was starting.
 */
function startPendingTurn(
  runtime: ClaudeRoleRuntime,
  role: RoleSession,
  turn: PendingTurn,
): PendingStart {
  const pending: PendingStart = {
    id: turn.id,
    controller: new AbortController(),
    settled: Promise.resolve(),
    failure: undefined,
    interrupted: false,
    sending: false,
  }
  const { signal } = pending.controller
  pending.settled = (async () => {
    try {
      const process = await ensureProcess(runtime, role, turn.env, signal)
      signal.throwIfAborted()
      const start = allEvents(role).length
      pending.sending = true
      await process.send(turn.id, turn.text, signal)
      role.admissions.push({ id: turn.id, text: turn.text, start, process })
      if (role.pending === pending) {
        role.pending = undefined
      }
    } catch (error) {
      pending.failure = error
    }
  })()
  return pending
}

/**
 * Admits `turn` on a role with no live process: its process starts behind it, and the admission waits up to
 * ADMISSION_START_WAIT_MS for that start. A start that fails in the window is thrown here and leaves the turn
 * unadmitted; an abort of the admission's `signal` in the window cancels the start and throws the abort's reason.
 * A start still running when the window ends stays pending, and the turn's wait covers it.
 */
async function admitStartingTurn(
  runtime: ClaudeRoleRuntime,
  role: RoleSession,
  turn: PendingTurn,
  signal: AbortSignal,
): Promise<void> {
  const pending = startPendingTurn(runtime, role, turn)
  role.pending = pending
  const window = AbortSignal.timeout(runtime.admissionStartWaitMs ?? ADMISSION_START_WAIT_MS)
  const outcome = await settledWithin(pending, AbortSignal.any([signal, window]))
  if (outcome === "waiting") {
    if (!signal.aborted) {
      return
    }
    pending.controller.abort()
    await pending.settled
    dropPending(role, pending)
    throw signal.reason
  }
  if (pending.failure !== undefined) {
    dropPending(role, pending)
    if (pending.interrupted) {
      throw interruptedTurn(pending)
    }
    throw pending.failure
  }
}

/** Clears the role's pending start when it is still `pending`, so a later turn is never mistaken for it. */
function dropPending(role: RoleSession, pending: PendingStart): void {
  if (role.pending === pending) {
    role.pending = undefined
  }
}

/** The interrupted turn a cancelled start reports, as the core reads any interrupted turn. */
function interruptedTurn(pending: PendingStart): SessionInterruptedError {
  return new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE, { cause: pending.failure })
}

/** Whether `pending` settled before `signal` aborted: `settled`, or `waiting` when the signal came first. */
function settledWithin(pending: PendingStart, signal: AbortSignal): Promise<"settled" | "waiting"> {
  if (signal.aborted) {
    return Promise.resolve("waiting")
  }
  return new Promise((resolve) => {
    const onAbort = (): void => resolve("waiting")
    signal.addEventListener("abort", onAbort, { once: true })
    pending.settled.then(() => {
      signal.removeEventListener("abort", onAbort)
      resolve("settled")
    })
  })
}

/** Whether the role's pending turn is still starting, which counts as a running turn. */
function startingTurn(role: RoleSession): PendingStart | undefined {
  const { pending } = role
  if (pending === undefined || pending.failure !== undefined) {
    return
  }
  return pending
}

/**
 * Waits out the role's pending start. A start that sent its turn returns, so the wait goes on to the turn; a
 * failed one is consumed and thrown, as an interrupted turn when an interrupt cancelled it and otherwise as an
 * undelivered turn naming the start's cause.
 */
async function awaitPendingStart(role: RoleSession, signal: AbortSignal): Promise<void> {
  const { pending } = role
  if (pending === undefined) {
    return
  }
  if ((await settledWithin(pending, signal)) === "waiting") {
    throw signal.reason
  }
  if (pending.failure === undefined) {
    return
  }
  dropPending(role, pending)
  if (pending.interrupted) {
    throw interruptedTurn(pending)
  }
  // Nothing was delivered, so the core admits the turn again, which starts the process again, as it does for a
  // start that fails during the admission; the start's own cause is the message either way.
  throw new SessionUndeliveredError(errorMessage(pending.failure), { cause: pending.failure })
}

/**
 * Cancels the role's starting turn, if any, as an interrupt, and says whether there was one: the start is aborted
 * without being awaited, so the interrupt stays bounded, and the turn's admission or wait reports it as interrupted.
 * A turn whose process started and is being sent is not cancelled: the caller interrupts the process, which owns it.
 */
function cancelPendingStart(role: RoleSession): boolean {
  const pending = startingTurn(role)
  if (pending === undefined || pending.sending) {
    return false
  }
  pending.interrupted = true
  pending.controller.abort()
  return true
}

/** Drops a failed start no wait has read, so it never fails a later turn. */
function dropFailedStart(role: RoleSession): void {
  if (role.pending?.failure !== undefined) {
    role.pending = undefined
  }
}

export { admitStartingTurn, awaitPendingStart, cancelPendingStart, dropFailedStart, startingTurn }
