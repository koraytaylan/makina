import { stopRequested } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { ignoreRejection } from "./noop.ts"
import { boundedTurn, type SessionApi } from "./sessions.ts"

const STOP_POLL_INTERVAL_MS = 500
/** Bound for one host interrupt request issued by a stop; it never delays the run signal. */
const STOP_INTERRUPT_TIMEOUT_MS = 30_000
/** Stop cause recorded when the caller's signal aborts without a usable reason. */
const PARENT_ABORT_FALLBACK = "parent signal aborted"
/**
 * Stop cause the monitor records when the dashboard stop marker appears; the
 * factory matches it to name a marker-driven stop.
 */
export const DASHBOARD_STOP_REASON = "stop requested from the dashboard"

export interface StopMonitor {
  /** Run cancellation signal observed by prompts, reviews, and gates. */
  controller: AbortController
  /** Clear polling and listener state after the run settles. */
  dispose: () => void
}

/**
 * Name the cause carried by an aborted caller signal: an `Error` message, a
 * non-empty string reason, a `DOMException` name, or a descriptive fallback,
 * so a stopped run never records an empty cause.
 */
export function parentAbortCause(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim() !== "") return reason.message
  if (typeof reason === "string" && reason.trim() !== "") return reason
  if (reason instanceof DOMException && reason.name) return reason.name
  return PARENT_ABORT_FALLBACK
}

/**
 * Watch the dashboard stop marker and the caller's signal independently of any
 * scheduler boundary. A stop snapshots the tracked role sessions, aborts the
 * run signal in the same tick so prompts and gates unwind immediately, and
 * sends every snapshotted session a bounded host interrupt; a hung or failed
 * interrupt can therefore never defer the stop.
 */
export function startStopMonitor(options: {
  root: string
  slug: string
  api: SessionApi
  sessions: Set<string>
  parentSignal?: AbortSignal
  log: (message: string) => void
  /** Bound for each host interrupt request; defaults to the host request bound. */
  interruptTimeoutMs?: number
}): StopMonitor {
  const controller = new AbortController()
  const interruptTimeoutMs = options.interruptTimeoutMs ?? STOP_INTERRUPT_TIMEOUT_MS
  let disposed = false
  let stopping = false

  const interrupt = (sessionId: string): Promise<unknown> => {
    const request = options.api.interrupt?.bind(options.api)
    if (!request) return Promise.resolve()
    return boundedTurn(
      (signal) => request({ sessionID: sessionId, resume: false }, { signal }),
      interruptTimeoutMs,
      `host interrupt for ${sessionId} timed out`,
    ).catch((error: unknown) => {
      // The run signal is already aborted, so factory work stops even if this turn cannot be interrupted.
      options.log(`stop interrupt for ${sessionId} failed: ${errorMessage(error)}`)
    })
  }

  const stop = async (reason: string): Promise<void> => {
    if (stopping || disposed) return
    stopping = true
    clearInterval(timer)
    // Snapshot before aborting: role cleanup untracks its session as soon as the signal aborts.
    const ids = [...options.sessions]
    const interrupts = ids.map(interrupt)
    controller.abort(new Error(reason))
    await Promise.allSettled(interrupts)
  }

  const onParentAbort = (): void => {
    ignoreRejection(stop(parentAbortCause(options.parentSignal?.reason)))
  }

  const timer = setInterval(() => {
    ignoreRejection(
      stopRequested(options.root, options.slug)
        .then((requested) => {
          if (requested) ignoreRejection(stop(DASHBOARD_STOP_REASON))
        })
        .catch((error) => options.log(`stop monitor failed: ${errorMessage(error)}`)),
    )
  }, STOP_POLL_INTERVAL_MS)
  options.parentSignal?.addEventListener("abort", onParentAbort, { once: true })
  if (options.parentSignal?.aborted) onParentAbort()

  return {
    controller,
    dispose: () => {
      disposed = true
      clearInterval(timer)
      options.parentSignal?.removeEventListener("abort", onParentAbort)
    },
  }
}
