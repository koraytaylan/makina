/**
 * The footer's poll: the session's run progress read from disk every second, and beside it the Now
 * view, looked at no more than once in a few seconds (`./footerWork.ts`), whether or not a run is read:
 * its reasons open the run panel, and its band is drawn while no run is. One timer serves both.
 * Overlapping reads are skipped and nothing publishes after the poll is stopped.
 */

import { checkoutRoot } from "@makina/core/dashboard.ts"
import { executionMayBeLive } from "@makina/core/dashboardRun.ts"
import { RUN_STATE_LABELS, type RunState } from "@makina/core/dashboardTypes.ts"
import { plainFailureCause } from "@makina/core/errorMessage.ts"
import { type FactoryProgressSnapshot, loadFactoryProgress } from "@makina/core/factoryProgress.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { workLook } from "./footerWork.ts"

/** How often the footer polls while a run or active work block is live. */
const REFRESH_INTERVAL_MS = 1000

/** How often the footer polls while no run or active work block is present. */
const IDLE_REFRESH_INTERVAL_MS = 5000

/** Time allowed for Git to resolve the session's checkout before the footer retries. */
const CHECKOUT_LOOKUP_TIMEOUT_MS = 5000

function isActiveNowView(view: NowView | undefined): boolean {
  if (view === undefined || !Array.isArray(view.blocks)) {
    return false
  }
  return view.blocks.some((block) => block.state === "working" || block.state === "repairing")
}

/** True when the progress snapshot represents a live or transitioning run rather than a settled state. */
function isLivePhase(phase: RunState): boolean {
  return executionMayBeLive(RUN_STATE_LABELS[phase])
}

function createAdaptiveSchedule(onFire: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduledDelay: number | undefined
  const schedule = (delay: number): void => {
    if (timer !== undefined) {
      if (delay === scheduledDelay) {
        return
      }
      clearTimeout(timer)
    }
    scheduledDelay = delay
    timer = setTimeout(() => {
      timer = undefined
      scheduledDelay = undefined
      onFire()
    }, delay)
  }
  const stop = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
  return { schedule, stop }
}

/** Where the poll publishes what it read. */
interface FooterPublish {
  /** A run's progress, or none; a failed read gives its cause and leaves the progress as it was. */
  readonly progress: (next: FactoryProgressSnapshot | undefined, cause?: string) => void
  /** The Now view at the footer's latest look and its checkout root, or none when the look failed. */
  readonly work: (view: NowView | undefined, rootPath?: string) => void
}

/**
 * Starts the poll for `sessionId` over the checkout holding `directory` and returns the function
 * that stops it. Run state lives under the checkout root even when the session opened a
 * subdirectory; a resolved root is kept, and an unreadable lookup is retried.
 */
function startFooterPoll(directory: string, sessionId: string, publish: FooterPublish): () => void {
  let disposed = false
  let loading = false
  let runActive = true
  let lastActiveWork = false
  let root: string | undefined
  const looking = workLook()
  const scheduler = createAdaptiveSchedule(() => ignoreRejection(refresh()))
  const lookAtWork = async (rootPath: string) => {
    const seen = await looking.look(rootPath)
    if (seen !== "kept" && !disposed) {
      lastActiveWork = isActiveNowView(seen)
      publish.work(seen, rootPath)
    }
  }
  const publishProgress = async (rootPath: string): Promise<void> => {
    try {
      const run = await loadFactoryProgress(rootPath, sessionId)
      if (!disposed) {
        runActive = run !== undefined && isLivePhase(run.phase)
        publish.progress(run)
      }
    } catch (error) {
      runActive = true
      if (!disposed) {
        publish.progress(undefined, plainFailureCause(error))
      }
    }
  }
  const scheduleNext = (): void => {
    if (!disposed) {
      let delay = IDLE_REFRESH_INTERVAL_MS
      if (runActive || lastActiveWork) {
        delay = REFRESH_INTERVAL_MS
      }
      scheduler.schedule(delay)
    }
  }
  const refresh = async (): Promise<void> => {
    if (loading || disposed) {
      return
    }
    loading = true
    try {
      root ??= await checkoutRoot(directory, {
        strict: true,
        timeoutMs: CHECKOUT_LOOKUP_TIMEOUT_MS,
      })
      if (!disposed) {
        await publishProgress(root)
        await lookAtWork(root)
      }
    } catch (error) {
      runActive = true
      if (!disposed) {
        publish.progress(undefined, `checkout lookup failed (${plainFailureCause(error)})`)
      }
    } finally {
      loading = false
      scheduleNext()
    }
  }
  scheduleNext()
  ignoreRejection(refresh())
  return () => {
    disposed = true
    scheduler.stop()
  }
}

export type { FooterPublish }
export { IDLE_REFRESH_INTERVAL_MS, REFRESH_INTERVAL_MS, startFooterPoll }
