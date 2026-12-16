/**
 * What the footer reads of the Now view: the view of the session's checkout, looked at no more than once
 * in a few seconds, since the footer's one timer fires every second and the look reads the tracker's
 * records and the work cards from disk. The look never asks the tracker itself: the band is drawn from
 * work makina already took, and a footer is on screen for as long as the TUI is, so the tracker's open
 * items are handed over as none. A look that fails is no band and opens nothing, never an error.
 */

import type { DashboardPlanPoll } from "@makina/core/dashboard.ts"
import { loadNowView } from "@makina/core/nowViewLoad.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"

/** The least time between two looks at the Now view. */
const WORK_LOOK_INTERVAL_MS = 4000

/** A throttled look at the Now view: `look` answers the view, or undefined when it was too soon or the look failed. */
interface WorkLook {
  readonly look: (root: string) => Promise<NowView | undefined | "kept">
}

/** A look at the Now view that waits {@link WORK_LOOK_INTERVAL_MS} between two reads; `"kept"` answers one skipped for that. */
function workLook(now: () => number = Date.now): WorkLook {
  let last = Number.NEGATIVE_INFINITY
  const planPoll: DashboardPlanPoll = {}
  return {
    look: async (root) => {
      if (now() - last < WORK_LOOK_INTERVAL_MS) {
        return "kept"
      }
      last = now()
      return await loadNowView(root, {
        now: last,
        work: undefined,
        planPoll,
        bandAt: last,
      }).catch(() => undefined)
    },
  }
}

export type { WorkLook }
export { WORK_LOOK_INTERVAL_MS, workLook }
