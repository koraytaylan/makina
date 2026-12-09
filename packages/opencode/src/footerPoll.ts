/**
 * The footer's poll: the session's run progress read from disk every second, and, while no run is read,
 * the Now view's band beside it, looked at no more than once in a few seconds (`./footerWork.ts`). One
 * timer serves both. Overlapping reads are skipped and nothing publishes after the poll is stopped.
 */

import { checkoutRoot } from "@makina/core/dashboard.ts"
import { plainFailureCause } from "@makina/core/errorMessage.ts"
import { type FactoryProgressSnapshot, loadFactoryProgress } from "@makina/core/factoryProgress.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { workLook } from "./footerWork.ts"

/** How often the footer polls. */
const REFRESH_INTERVAL_MS = 1000

/** Where the poll publishes what it read. */
interface FooterPublish {
  /** A run's progress, or none; a failed read gives its cause and leaves the progress as it was. */
  readonly progress: (next: FactoryProgressSnapshot | undefined, cause?: string) => void
  /** The Now view while no run is read, or none. */
  readonly work: (view: NowView | undefined) => void
}

/**
 * Starts the poll for `sessionId` over the checkout holding `directory` and returns the function
 * that stops it. Run state lives under the checkout root even when the session opened a
 * subdirectory; the root is resolved once, keeping the raw path outside a repository.
 */
function startFooterPoll(directory: string, sessionId: string, publish: FooterPublish): () => void {
  let disposed = false
  let loading = false
  let root: Promise<string> | undefined
  const looking = workLook()
  const lookAtWork = async (rootPath: string, run: FactoryProgressSnapshot | undefined) => {
    if (run !== undefined) {
      looking.reset()
      publish.work(undefined)
      return
    }
    const seen = await looking.look(rootPath)
    if (seen !== "kept" && !disposed) {
      publish.work(seen)
    }
  }
  const refresh = async (): Promise<void> => {
    if (loading || disposed) {
      return
    }
    loading = true
    try {
      root ??= checkoutRoot(directory).catch(() => directory)
      const rootPath = await root
      const run = await loadFactoryProgress(rootPath, sessionId)
      if (!disposed) {
        publish.progress(run)
      }
      await lookAtWork(rootPath, run)
    } catch (error) {
      if (!disposed) {
        publish.progress(undefined, plainFailureCause(error))
      }
    } finally {
      loading = false
    }
  }
  ignoreRejection(refresh())
  const timer = setInterval(() => ignoreRejection(refresh()), REFRESH_INTERVAL_MS)
  return () => {
    disposed = true
    clearInterval(timer)
  }
}

export type { FooterPublish }
export { startFooterPoll }
