import { stopRequested } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { ignoreRejection } from "./noop.ts"
import type { SessionApi } from "./sessions.ts"

const STOP_POLL_INTERVAL_MS = 500

export interface StopMonitor {
  /** Run cancellation signal observed by prompts, reviews, and gates. */
  controller: AbortController
  /** Clear polling and listener state after the run settles. */
  dispose: () => void
}

/**
 * Watch the dashboard stop marker and the caller's signal independently of any
 * scheduler boundary. A stop interrupts every active role session through the
 * host's own cancellation API, then aborts the run signal so prompts and gates
 * unwind immediately instead of finishing the current fix pass.
 */
export function startStopMonitor(options: {
  root: string
  slug: string
  api: SessionApi
  sessions: Set<string>
  parentSignal?: AbortSignal
  log: (message: string) => void
}): StopMonitor {
  const controller = new AbortController()
  let disposed = false
  let stopping = false

  const interruptAll = async (): Promise<void> => {
    const ids = [...options.sessions]
    await Promise.allSettled(
      ids.map(async (sessionId) => {
        try {
          await options.api.interrupt?.({ sessionID: sessionId, resume: false })
        } catch {
          // Aborting the run signal still stops factory work if one host turn cannot be interrupted.
        }
      }),
    )
  }

  const stop = async (reason: string): Promise<void> => {
    if (stopping || disposed) return
    stopping = true
    await interruptAll()
    controller.abort(new Error(reason))
  }

  const onParentAbort = (): void => {
    const reason = options.parentSignal?.reason
    const message = reason instanceof Error && reason.message ? reason.message : ""
    ignoreRejection(stop(message))
  }

  options.parentSignal?.addEventListener("abort", onParentAbort, { once: true })
  if (options.parentSignal?.aborted) onParentAbort()
  const timer = setInterval(() => {
    ignoreRejection(
      stopRequested(options.root, options.slug)
        .then((requested) => {
          if (requested) ignoreRejection(stop("stop requested from the dashboard"))
        })
        .catch((error) => options.log(`stop monitor failed: ${errorMessage(error)}`)),
    )
  }, STOP_POLL_INTERVAL_MS)

  return {
    controller,
    dispose: () => {
      disposed = true
      clearInterval(timer)
      options.parentSignal?.removeEventListener("abort", onParentAbort)
    },
  }
}
