/**
 * How often the engine asks the mod to redraw the run views while nothing happens that would ask it.
 * A stage report, a work card or the watch's activity asks for a redraw by itself, but a running clock
 * (`4:10`), a coarse age, the watch's "next look in" and work another process does in the same checkout
 * change with no event. So the engine paces the redraws: every {@link LIVE_REDRAW_MS} while the view
 * last built for the band has a block whose clock runs (work or repair), every {@link QUIET_REDRAW_MS}
 * otherwise. The band request records which pace applies; before the first one the pace is quiet. The
 * mod starts no timer: it only draws what each redraw reads.
 */

import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import type { BandPace } from "./bandModel.ts"
import type { BridgeProducer } from "./bridgeQueue.ts"

/** Redraw interval while a clock runs, and while only coarse ages and the watch's look can change. */
const LIVE_REDRAW_MS = 2000
const QUIET_REDRAW_MS = 60_000

/** Registry name of the pace state, shared by the band request that records it and the pacer that reads it. */
const REDRAW_PACE_REGISTRY_NAME = "claude-redraw-pace"

/** The pace the band request last recorded, and who is told when it changes. */
interface PaceState {
  pace: BandPace
  readonly listeners: Set<() => void>
}

function paceState(): PaceState {
  return reloadSafeRegistry(
    REDRAW_PACE_REGISTRY_NAME,
    (): PaceState => ({ pace: "quiet", listeners: new Set() }),
  )
}

/** The pace of a view: live while any block is at work or repairing, quiet otherwise. */
function redrawPaceOf(view: Pick<NowView, "blocks">): BandPace {
  if (view.blocks.some((block) => block.state === "working" || block.state === "repairing")) {
    return "live"
  }
  return "quiet"
}

/** Records the pace the band request built its view for; a pacer waiting at the other pace is told. */
function recordRedrawPace(pace: BandPace): void {
  const state = paceState()
  if (state.pace === pace) {
    return
  }
  state.pace = pace
  for (const listener of [...state.listeners]) {
    listener()
  }
}

/** A timer handle that may be told not to keep the process alive. */
interface PaceHandle {
  readonly unref?: () => unknown
}

/** The two timer functions a pacer uses; tests hand it fakes. */
interface PaceTimers {
  readonly setTimeout: (callback: () => void, ms: number) => PaceHandle
  readonly clearTimeout: (handle: PaceHandle) => void
}

const REAL_TIMERS: PaceTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * Starts the pacer: one `ui.refresh` on the queue every pace interval, the interval chosen at each
 * arming from the recorded pace and re-armed the moment the pace changes. The queue coalesces a refresh
 * while one is unacked, and refuses one once it is closed, which has no one left to draw for. The timer
 * never keeps the process alive. Answers the function that stops it, which the engine's unload calls.
 */
function startRedrawPacer(queue: BridgeProducer, timers: PaceTimers = REAL_TIMERS): () => void {
  const state = paceState()
  state.pace = "quiet"
  let handle: PaceHandle | undefined
  let stopped = false
  const intervalOf = (pace: BandPace): number => {
    if (pace === "live") {
      return LIVE_REDRAW_MS
    }
    return QUIET_REDRAW_MS
  }
  const cancel = (): void => {
    if (handle !== undefined) {
      timers.clearTimeout(handle)
      handle = undefined
    }
  }
  const arm = (): void => {
    cancel()
    if (stopped) {
      return
    }
    handle = timers.setTimeout(() => {
      handle = undefined
      queue.enqueue({ kind: "ui.refresh" })
      arm()
    }, intervalOf(state.pace))
    handle.unref?.()
  }
  state.listeners.add(arm)
  arm()
  return () => {
    stopped = true
    cancel()
    state.listeners.delete(arm)
  }
}

export type { PaceHandle, PaceTimers }
export { LIVE_REDRAW_MS, QUIET_REDRAW_MS, recordRedrawPace, redrawPaceOf, startRedrawPacer }
