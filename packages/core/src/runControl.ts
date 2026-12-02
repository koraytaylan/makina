import { stopRequestReason } from "./checkpointStop.ts"
import { errorMessage } from "./errorMessage.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { ignoreRejection } from "./noop.ts"
import { boundedHostRequest, HOST_REQUEST_TIMEOUT_MS, type SessionApi } from "./sessions.ts"

/**
 * Interrupts one tracked session through the host within `timeoutMs`. A failed or late interrupt is
 * reported to `log` and never throws, so one hung session cannot defer the rest of a stop.
 */
function interruptSession(
  api: SessionApi,
  sessionId: string,
  timeoutMs: number,
  log: (message: string) => void,
): Promise<void> {
  const request = api.interrupt?.bind(api)
  if (!request) {
    return Promise.resolve()
  }
  return boundedHostRequest(
    (signal) => request({ [SESSION_ID_FIELD]: sessionId, resume: false }, { signal }),
    timeoutMs,
    `host interrupt for ${sessionId} timed out`,
  ).then(
    () => undefined,
    (error: unknown) => {
      log(`stop interrupt for ${sessionId} failed: ${errorMessage(error)}`)
    },
  )
}

const STOP_POLL_INTERVAL_MS = 500
/** Stop cause recorded when the caller's signal aborts without a usable reason. */
const PARENT_ABORT_FALLBACK = "parent signal aborted"

interface StopMonitor {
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
function parentAbortCause(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim() !== "") {
    return reason.message
  }
  if (typeof reason === "string" && reason.trim() !== "") {
    return reason
  }
  if (reason instanceof DOMException && reason.name) {
    return reason.name
  }
  return PARENT_ABORT_FALLBACK
}

/**
 * Watch the plan's kill-switch marker and the caller's signal independently of any
 * scheduler boundary. A stop snapshots the tracked role sessions, aborts the
 * run signal in the same tick so prompts and gates unwind immediately, and
 * sends every snapshotted session a bounded host interrupt; a hung or failed
 * interrupt can therefore never defer the stop.
 */
function startStopMonitor(options: {
  root: string
  slug: string
  api: SessionApi
  sessions: Set<string>
  parentSignal?: AbortSignal
  log: (message: string) => void
  /** Bound for each host interrupt request; defaults to `HOST_REQUEST_TIMEOUT_MS`, and never delays the run signal. */
  interruptTimeoutMs?: number
}): StopMonitor {
  const controller = new AbortController()
  const interruptTimeoutMs = options.interruptTimeoutMs ?? HOST_REQUEST_TIMEOUT_MS
  let disposed = false
  let stopping = false

  // The run signal is already aborted, so factory work stops even if a turn cannot be interrupted.
  const interrupt = (sessionId: string): Promise<void> =>
    interruptSession(options.api, sessionId, interruptTimeoutMs, options.log)

  const stop = async (reason: string): Promise<void> => {
    if (stopping || disposed) {
      return
    }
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
      stopRequestReason(options.root, options.slug)
        .then((reason) => {
          // The reason names the route that wrote the marker (dashboard, chat or kill switch).
          if (reason) {
            ignoreRejection(stop(reason))
          }
        })
        .catch((error) => options.log(`stop monitor failed: ${errorMessage(error)}`)),
    )
  }, STOP_POLL_INTERVAL_MS)
  options.parentSignal?.addEventListener("abort", onParentAbort, { once: true })
  if (options.parentSignal?.aborted) {
    onParentAbort()
  }

  return {
    controller,
    dispose: () => {
      disposed = true
      clearInterval(timer)
      options.parentSignal?.removeEventListener("abort", onParentAbort)
    },
  }
}

export type { StopMonitor }
export { interruptSession, parentAbortCause, STOP_POLL_INTERVAL_MS, startStopMonitor }
