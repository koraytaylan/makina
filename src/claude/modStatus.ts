/**
 * The Claude Code mod's refresh tick: the redraw of the dashboard pane and progress band that runs
 * once a second and after every delivered request. Claude Code draws a plugin status as a pinned
 * notice, so the mod pins none: live progress shows in the band above the prompt and in the pane.
 */

import { ignoreRejection } from "../noop.ts"
import { MOD_REQUEST_COMMAND_NAME } from "./commandCatalog.ts"
import { postFirstFacts } from "./modFacts.ts"
import { advancePaneSpinner, refreshOpenPane } from "./modPane.ts"
import { runCommandInEngine } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { refreshProgressBand } from "./progressBandHook.ts"

/** How often the mod refreshes the pane and the band; a run's progress stays current at this pace. */
const REFRESH_TICK_MS = 1000

/**
 * Re-reads the dashboard pane's model and the progress band's reading, then redraws both with one
 * ui.render invalidation (P5-D6). The refresh tick, a ui.refresh request and every delivered report,
 * notice and activity run it, so a run event shows on the surfaces at once and not a tick later.
 */
async function redrawRunViews($: ModHookContext, signal: AbortSignal): Promise<void> {
  await refreshOpenPane($, signal)
  await refreshProgressBand((args) => runCommandInEngine($, MOD_REQUEST_COMMAND_NAME, args))
  if (!signal.aborted) {
    $.ui.invalidate("ui.render")
  }
}

/** One refresh tick: the pane's spinner moves one frame, the first facts go out, then the open pane and the band are redrawn. */
async function refreshTick($: ModHookContext, signal: AbortSignal): Promise<void> {
  advancePaneSpinner()
  await postFirstFacts($)
  await redrawRunViews($, signal)
}

/**
 * Starts the refresh tick of the main chat: one tick now and then one per period, with at most one
 * in flight, until the session's unload aborts `signal`.
 */
function startRefreshTick($: ModHookContext, signal: AbortSignal): void {
  let inFlight = false
  const tick = (): void => {
    if (signal.aborted || inFlight) {
      return
    }
    inFlight = true
    ignoreRejection(
      refreshTick($, signal).finally(() => {
        inFlight = false
      }),
    )
  }
  const timer = $.clock.every(REFRESH_TICK_MS, tick)
  // An already-aborted signal never fires its listener, so cancel the timer here instead.
  if (signal.aborted) {
    timer.cancel()
    return
  }
  signal.addEventListener("abort", () => timer.cancel(), { once: true })
  tick()
}

export { redrawRunViews, refreshTick, startRefreshTick }
