/**
 * Bounded stdin writes and control requests of a role process: each stdin record is written under a
 * deadline, and a control request waits for Claude's answer, abandoning the wait when it gives up.
 */

import { randomUUID } from "node:crypto"
import { asRefusal, errorMessage } from "@makina/core/errorMessage.ts"
import { journalSessionLine } from "@makina/core/journal.ts"
import { noop } from "@makina/core/noop.ts"
import type { JsonRecord, Session } from "./roleSession.ts"
import { journalNameOf, WIRE_REQUEST_ID } from "./roleSession.ts"
import { abandonControl, failSession, stdinOpen } from "./roleSessionRecords.ts"

/** A stdin write whose answer is bounded by a deadline; see {@link writeWithDeadline}. */
interface DeadlineWrite<T> {
  /** The answer, which rejects at the deadline, on abort, or with the write's own refusal. */
  readonly answer: Promise<T>
  /** Whether stdin refused the write, so the process never received it. */
  readonly refused: () => boolean
  /** Clears the deadline timer; the caller invokes it in `finally`. */
  readonly dispose: () => void
}

/**
 * Writes one stdin record and bounds its answer by `timeoutMs` and `signal`. The deadline starts before the write, so a
 * stdin that never drains is bounded too. `answerOf` maps the write's confirmation to the answer. A write given up while
 * stdin has neither confirmed nor refused it runs `onUnconfirmed`, since it may still reach stdin later.
 */
function writeWithDeadline<T>(
  session: Session,
  record: JsonRecord,
  bound: {
    readonly timeoutMs: number
    readonly timeoutMessage: string
    readonly signal: AbortSignal | undefined
    readonly onUnconfirmed: () => void
  },
  answerOf: (confirmed: Promise<void>) => Promise<T>,
): DeadlineWrite<T> {
  let state: "pending" | "confirmed" | "refused" = "pending"
  const written = writeLine(session, record).then(
    () => {
      state = "confirmed"
    },
    (error: unknown) => {
      state = "refused"
      throw error
    },
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(asRefusal(bound.timeoutMessage)))
    }, bound.timeoutMs)
  })
  let bounded = Promise.race([answerOf(written), deadline])
  if (bound.signal !== undefined) {
    bounded = untilAborted(bounded, bound.signal)
  }
  const answer = bounded.catch((error: unknown) => {
    if (state === "pending") {
      bound.onUnconfirmed()
    }
    throw error
  })
  return {
    answer,
    refused: () => state === "refused",
    dispose: () => clearTimeout(timer),
  }
}

/** One control request, bounded by `timeoutMs`; a `signal`, when given, also abandons the wait. */
async function sendControl(
  session: Session,
  request: JsonRecord,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<JsonRecord> {
  const requestId = randomUUID()
  const reply = new Promise<JsonRecord>((resolve, reject) => {
    session.controls.set(requestId, { resolve, reject })
  })
  const write = writeWithDeadline<JsonRecord>(
    session,
    { type: "control_request", [WIRE_REQUEST_ID]: requestId, request },
    {
      timeoutMs,
      timeoutMessage: `role control request timed out after ${timeoutMs} ms`,
      signal,
      onUnconfirmed: noop,
    },
    (confirmed) => confirmed.then(() => reply),
  )
  try {
    return await write.answer
  } finally {
    write.dispose()
    // A request whose write was not refused and whose waiter is still pending gave up. Its write may still reach
    // stdin and be answered, so it is remembered, even when the write never confirmed. A refused write was never sent.
    if (session.controls.delete(requestId) && !write.refused()) {
      abandonControl(session, requestId)
    }
  }
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

function writeLine(session: Session, record: JsonRecord): Promise<void> {
  const stdin = session.child?.stdin
  if (stdin === undefined || !stdinOpen(session)) {
    return Promise.reject(new Error(asRefusal("role stdin is closed")))
  }
  const line = JSON.stringify(record)
  journalSessionLine(journalNameOf(session), "sent", line)
  return new Promise((resolve, reject) => {
    stdin.write(`${line}\n`, (error) => {
      if (error) {
        failSession(session, `role stdin write failed: ${errorMessage(error)}`)
        reject(error)
        return
      }
      resolve()
    })
  })
}

/** True when `work` settles within `timeoutMs`; the timer is always cleared. */
async function settlesWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  const settled = work.then(
    () => true,
    () => true,
  )
  try {
    return await Promise.race([settled, deadline])
  } finally {
    clearTimeout(timer)
  }
}

export { sendControl, settlesWithin, untilAborted, writeWithDeadline }
