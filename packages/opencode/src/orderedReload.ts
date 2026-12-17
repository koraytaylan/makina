/**
 * The reload a polled TUI view runs: loads publish in call order, so an older load that finishes
 * late never replaces a newer snapshot, a poll is skipped while another load is in flight, and
 * nothing publishes once the view is disposed.
 */

import { onCleanup } from "solid-js"

/** A reload: every explicit call loads; a `poll` call is skipped while another load is in flight; `invalidate` discards in-flight loads. */
type OrderedReload = ((options?: { poll?: boolean }) => Promise<void>) & {
  invalidate: () => void
}

/** What one reload does with its load. */
interface ReloadSteps<T> {
  /** Reads the snapshot. */
  load: (poll: boolean) => Promise<T>
  /** Shows a snapshot newer than every one shown before. */
  publish: (snapshot: T) => void
  /** Shows why a load newer than every one shown before failed. */
  fail: (cause: unknown) => void
  /** Runs after every load that ends while the view is mounted, shown or not. */
  settled?: () => void
}

/**
 * Build the reload of a view from its steps. Call it inside the view's owner, whose cleanup marks
 * it disposed. The returned reload always fulfills: a failed load reaches `fail`.
 */
function orderedReload<T>(steps: ReloadSteps<T>): OrderedReload {
  let issued = 0
  let published = 0
  let inFlight = 0
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const current = (generation: number): boolean => !disposed && generation > published
  const reload = async ({ poll = false } = {}) => {
    if (poll && inFlight > 0) {
      return
    }
    issued += 1
    const generation = issued
    inFlight += 1
    try {
      const snapshot = await steps.load(poll)
      if (!current(generation)) {
        return
      }
      published = generation
      steps.publish(snapshot)
    } catch (cause) {
      if (!current(generation)) {
        return
      }
      published = generation
      steps.fail(cause)
    } finally {
      inFlight -= 1
      if (!disposed) {
        steps.settled?.()
      }
    }
  }
  return Object.assign(reload, {
    invalidate: () => {
      published = issued
    },
  })
}

export type { OrderedReload }
export { orderedReload }
