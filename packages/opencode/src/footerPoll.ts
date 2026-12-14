/**
 * The footer's poll: the session's run progress read from disk every second, and beside it the Now
 * view, looked at no more than once in a few seconds (`./footerWork.ts`), whether or not a run is read:
 * its reasons open the run panel, and its band is drawn while no run is. One timer serves both.
 * Overlapping reads are skipped and nothing publishes after the poll is stopped.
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
  /** The Now view at the footer's latest look and its checkout root, or none when the look failed. */
  readonly work: (view: NowView | undefined, rootPath?: string) => void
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
  const lookAtWork = async (rootPath: string) => {
    const seen = await looking.look(rootPath)
    if (seen !== "kept" && !disposed) {
      publish.work(seen, rootPath)
    }
  }
  const publishProgress = async (rootPath: string): Promise<void> => {
    try {
      const run = await loadFactoryProgress(rootPath, sessionId)
      if (!disposed) {
        publish.progress(run)
      }
    } catch (error) {
      if (!disposed) {
        publish.progress(undefined, plainFailureCause(error))
      }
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
      await publishProgress(rootPath)
      await lookAtWork(rootPath)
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
