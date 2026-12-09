/** The engine's pacing of the redraws: a refresh each 2 seconds while a clock runs and each minute otherwise, by the band's view. */
import { expect, test } from "bun:test"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { required } from "@makina/core/test/required.ts"
import { within } from "@makina/core/test/timing.ts"
import { bridgeRefusal } from "../src/bridgeProtocol.ts"
import type { BridgeProducer } from "../src/bridgeQueue.ts"
import { startClaudeServer } from "../src/lifecycle.ts"
import { progressBandReply } from "../src/progressBand.ts"
import {
  LIVE_REDRAW_MS,
  type PaceHandle,
  type PaceTimers,
  QUIET_REDRAW_MS,
  recordRedrawPace,
  redrawPaceOf,
  startRedrawPacer,
} from "../src/redrawPace.ts"
import { repository } from "./claudeBridgeHarness.ts"
import {
  coreHost,
  engineConfig,
  fakeQueue,
  projectDirectory,
  serveUntilAborted,
  WAIT_LABEL,
} from "./claudeLifecycleFixtures.ts"
import { startIntegratingRun } from "./claudeLiveRunFixture.ts"
import {
  approvalView,
  failedView,
  gatesView,
  implementingView,
  waitingView,
  watchingView,
} from "./claudePaneNowScenes.ts"

const scratch = scratchDirectories("claude-redraw-pace-")
const REFRESH = "enqueue:ui.refresh"
/** The timers a pacer arms at its start, each of them told not to keep the process alive. */
const ONE_ARMING = 1

/** A pending timer of the fake clock: its callback and the delay it was asked for. */
interface Pending {
  readonly callback: () => void
  readonly ms: number
}

/** Timers that run nothing by themselves: a test fires the one pending timer, and reads what is pending and unref'd. */
class FakeTimers implements PaceTimers {
  pending: Pending | undefined
  unrefs = 0
  private readonly handles = new Map<PaceHandle, Pending>()

  setTimeout = (callback: () => void, ms: number): PaceHandle => {
    const entry: Pending = { callback, ms }
    const handle: PaceHandle = {
      unref: () => {
        this.unrefs += 1
      },
    }
    this.handles.set(handle, entry)
    this.pending = entry
    return handle
  }

  clearTimeout = (handle: PaceHandle): void => {
    if (this.handles.get(handle) === this.pending) {
      this.pending = undefined
    }
    this.handles.delete(handle)
  }

  /** Runs the pending timer, as the clock reaching its delay does. */
  fire(): void {
    const { pending } = this
    this.pending = undefined
    pending?.callback()
  }
}

/** Starts a pacer on a recording queue over fake timers. */
function pacer(queue: BridgeProducer = fakeQueue().queue) {
  const timers = new FakeTimers()
  const stop = startRedrawPacer(queue, timers)
  return { timers, stop }
}

test("before any band request the pace is quiet: a refresh each minute, and the timer never keeps the process alive", () => {
  const { queue, calls } = fakeQueue()
  const { timers, stop } = pacer(queue)
  expect(timers.pending?.ms).toBe(QUIET_REDRAW_MS)
  expect(timers.unrefs).toBe(ONE_ARMING)
  timers.fire()
  timers.fire()
  expect(calls).toEqual([REFRESH, REFRESH])
  expect(timers.pending?.ms).toBe(QUIET_REDRAW_MS)
  expect(timers.unrefs).toBe(ONE_ARMING + calls.length)
  stop()
})

test("a live view is refreshed each 2 seconds, and the pace changes the moment the view does", () => {
  const { queue, calls } = fakeQueue()
  const { timers, stop } = pacer(queue)
  recordRedrawPace("live")
  expect(timers.pending?.ms).toBe(LIVE_REDRAW_MS)
  timers.fire()
  timers.fire()
  timers.fire()
  expect(calls).toEqual([REFRESH, REFRESH, REFRESH])
  expect(timers.pending?.ms).toBe(LIVE_REDRAW_MS)
  recordRedrawPace("quiet")
  expect(timers.pending?.ms).toBe(QUIET_REDRAW_MS)
  expect(calls).toEqual([REFRESH, REFRESH, REFRESH])
  recordRedrawPace("quiet")
  expect(timers.pending?.ms).toBe(QUIET_REDRAW_MS)
  stop()
})

test("a pacer starts quiet whatever pace an earlier engine of the process left", () => {
  const first = pacer()
  recordRedrawPace("live")
  first.stop()
  const second = pacer()
  expect(second.timers.pending?.ms).toBe(QUIET_REDRAW_MS)
  second.stop()
})

test("a stopped pacer holds no timer, asks for no redraw and ignores a later pace", () => {
  const { queue, calls } = fakeQueue()
  const { timers, stop } = pacer(queue)
  stop()
  expect(timers.pending).toBeUndefined()
  recordRedrawPace("live")
  expect(timers.pending).toBeUndefined()
  recordRedrawPace("quiet")
  expect(calls).toEqual([])
})

test("a queue that refuses a refresh is no error, and the next refresh is still asked for", () => {
  const { queue } = fakeQueue()
  let refused = 0
  const refusing: BridgeProducer = {
    ...queue,
    enqueue: () => {
      refused += 1
      return bridgeRefusal("closed", "the queue is closed")
    },
  }
  const { timers, stop } = pacer(refusing)
  timers.fire()
  timers.fire()
  expect(refused).toBe(2)
  expect(timers.pending?.ms).toBe(QUIET_REDRAW_MS)
  stop()
})

test("a view is live while a block works or repairs, and quiet while it waits for a person, a review or the watch", () => {
  expect(redrawPaceOf(implementingView())).toBe("live")
  expect(redrawPaceOf(gatesView())).toBe("live")
  expect(redrawPaceOf(failedView())).toBe("quiet")
  expect(redrawPaceOf(approvalView())).toBe("quiet")
  expect(redrawPaceOf(waitingView())).toBe("quiet")
  expect(redrawPaceOf(watchingView())).toBe("quiet")
  const block = required(implementingView().blocks[0], "the implementing block")
  expect(redrawPaceOf({ blocks: [{ ...block, state: "repairing" }] })).toBe("live")
})

test("the band request records the pace of the view it built, so a pacer follows the work", () =>
  withStateHome("claude-redraw-pace-band-", async () => {
    const root = await repository(scratch)
    const { timers, stop } = pacer()
    await progressBandReply(root)
    expect(timers.pending?.ms).toBe(QUIET_REDRAW_MS)
    await startIntegratingRun(root, "0001-paced")
    const answer = JSON.parse(await progressBandReply(root)) as { pace: string }
    expect(answer.pace).toBe("live")
    expect(timers.pending?.ms).toBe(LIVE_REDRAW_MS)
    stop()
  }))

test("a loaded engine paces the redraws, and its unload stops the pacer", async () => {
  const events: string[] = []
  const { queue } = fakeQueue(events)
  const timers = new FakeTimers()
  const lifecycle = await within(
    startClaudeServer(engineConfig(projectDirectory()), queue, {
      createHost: coreHost(events),
      serve: serveUntilAborted(),
      paceTimers: timers,
    }),
    WAIT_LABEL,
  )
  expect(timers.pending?.ms).toBe(QUIET_REDRAW_MS)
  await within(lifecycle.unload(), WAIT_LABEL)
  expect(timers.pending).toBeUndefined()
})
