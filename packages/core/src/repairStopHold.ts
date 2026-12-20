/** What a repair a person started holds while it works: a lock on each plan it repairs and a watch of their stop markers. */

import { acquireRepairLock } from "./checkpointLock.ts"
import {
  readStopMarker,
  restoreStopMarker,
  stopRequestedSince,
  stopRequestReason,
} from "./checkpointStop.ts"
import { disposeInOrder, failAfterCleanup } from "./dispose.ts"
import { asRefusal, errorMessage } from "./errorMessage.ts"
import { ignoreRejection } from "./noop.ts"
import { STOP_POLL_INTERVAL_MS } from "./runControl.ts"
import { findSequentially, forEachSequentially } from "./sequential.ts"

/** The hold of a repair on its plans; `release` ends the watch, frees the locks and consumes a stop. */
interface RepairStopHold {
  release: () => Promise<void>
}

/** One held plan: the lock's release and the stop marker's text when the lock was taken. */
interface HeldPlan {
  slug: string
  baseline: string | undefined
  release: () => Promise<void>
}

/** Take the repair lock of `slug`, remembering the stop marker already there so only a later one counts. */
async function holdPlan(root: string, slug: string): Promise<HeldPlan> {
  let baseline: string | undefined
  const release = await acquireRepairLock(root, slug, async () => {
    try {
      baseline = await readStopMarker(root, slug)
    } catch (error) {
      throw new Error(
        asRefusal(
          `the stop marker of ${slug} cannot be read (${errorMessage(error)}), so a stop of its repair could not be told from an earlier one; remove it if no makina run is at work on ${slug}`,
        ),
        { cause: error },
      )
    }
  })
  return { slug, baseline, release }
}

/**
 * Watch the stop markers of `held`, as a run's stop monitor does, and call `onStop` once with the
 * first stop requested after the hold began. The marker is a stop at the repair only if it differs
 * from the one that was there when the plan was locked, which belongs to the run that left it.
 * @returns What ends the watch.
 */
function watchStopMarkers(
  root: string,
  held: readonly HeldPlan[],
  onStop: (reason: string) => void,
): () => void {
  let polling = false
  let stopped = false
  // A marker that vanished since it was seen is no stop; the next poll reads again.
  const stopOf = async (plan: HeldPlan): Promise<string | undefined> => {
    if (await stopRequestedSince(root, plan.slug, plan.baseline)) {
      return await stopRequestReason(root, plan.slug)
    }
  }
  const poll = async (): Promise<void> => {
    const reason = await findSequentially(held, stopOf)
    if (reason !== undefined && !stopped) {
      stopped = true
      clearInterval(timer)
      onStop(reason)
    }
  }
  const timer = setInterval(() => {
    if (polling || stopped) {
      return
    }
    polling = true
    ignoreRejection(
      poll().finally(() => {
        polling = false
      }),
    )
  }, STOP_POLL_INTERVAL_MS)
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

/**
 * Lock every plan in `slugs` for a repair a person started, so a stop of the plan reaches the
 * repair, and watch their stop markers: `onStop` gets the reason of the first stop requested after
 * this call. The hold is released on any failure here, and by `release` when the repair ends in any
 * way: the locks are freed, then each marker a stop was requested through is consumed
 * ({@link restoreStopMarker}), so a stop of the repair never stops a later run or repair.
 * @throws {Error} A refusal when a plan is held by a run or another repair, or a stop marker cannot
 *   be read; no lock of this hold remains.
 */
async function holdRepairPlans(
  root: string,
  slugs: readonly string[],
  onStop: (reason: string) => void,
): Promise<RepairStopHold> {
  if (slugs.length === 0) {
    return { release: () => Promise.resolve() }
  }
  const held: HeldPlan[] = []
  try {
    await forEachSequentially(slugs, async (slug) => {
      held.push(await holdPlan(root, slug))
    })
  } catch (error) {
    return await failAfterCleanup(error, heldPlansReleases(root, held), "repair lock")
  }
  const unwatch = watchStopMarkers(root, held, onStop)
  let releasing: Promise<void> | undefined
  return {
    release: () => {
      releasing ??= disposeInOrder(
        [async () => unwatch(), ...heldPlansReleases(root, held)],
        "repair stop hold",
      )
      return releasing
    },
  }
}

/** The steps that free `held`: each lock, then the marker its stop was requested through. */
function heldPlansReleases(root: string, held: readonly HeldPlan[]): (() => Promise<void>)[] {
  return held.flatMap((plan) => [
    plan.release,
    () => restoreStopMarker(root, plan.slug, plan.baseline),
  ])
}

export type { RepairStopHold }
export { holdRepairPlans }
