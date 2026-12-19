/**
 * The footer while no run is live: the Now view's band stands where the run's progress bar would, a left
 * press toggles the run panel, the panel opens once when work that is not a run starts, and the view is
 * looked at no more than once in a few seconds by the footer's one timer.
 */

import { afterEach, expect, mock, setSystemTime, test } from "bun:test"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { MouseButton } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { FactoryProgress } from "../src/factoryProgressView.tsx"
import { WORK_LOOK_INTERVAL_MS } from "../src/footerWork.ts"
import { RUN_PANEL_NAME } from "../src/runPanel.ts"
import {
  FOOTER_SESSION,
  footerHarness,
  INITIAL_PROGRESS,
  NOTHING_RUNNING,
  scenarioView,
} from "./tuiProgressFixture.ts"

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  setSystemTime()
  mock.restore()
})

const FRAME_SIZE = { width: 100, height: 3 }
const POLL = { attempts: 100, intervalMs: 5 }
const BAND_CELL = { x: 4, y: 0 }

/** A harness whose run read finds no run and whose look at the work finds `view`. */
function bandHarness(view: NowView = scenarioView("a reading")) {
  const harness = footerHarness()
  harness.load.mockResolvedValue(undefined)
  harness.work.mockResolvedValue(view)
  return harness
}

/** Renders the footer and waits for the first look at the work to land. */
async function mountFooter(harness: ReturnType<typeof footerHarness>): Promise<TestRendererSetup> {
  setup = await testRender(
    () => <FactoryProgress context={harness.context} sessionId={FOOTER_SESSION} />,
    FRAME_SIZE,
  )
  await setup.renderOnce()
  await pollUntil(() => harness.work.mock.calls.length > 0, POLL)
  await Bun.sleep(POLL.intervalMs)
  await setup.renderOnce()
  return setup
}

/** The look at the work lets the throttle pass, then one more poll and its render. */
async function pollAfterThrottle(harness: ReturnType<typeof footerHarness>): Promise<void> {
  setSystemTime(new Date(Date.now() + WORK_LOOK_INTERVAL_MS + 1))
  harness.tick()
  await Bun.sleep(POLL.intervalMs * 2)
  await setup?.renderOnce()
}

test("reports an unresolved checkout as unreadable and retries before reading its progress", async () => {
  const nested = "repo/packages/app"
  const harness = footerHarness(() => nested)
  harness.resolveRoot
    .mockRejectedValueOnce(Object.assign(new Error("unreadable checkout"), { code: "EACCES" }))
    .mockResolvedValue("repo")
  setup = await testRender(
    () => <FactoryProgress context={harness.context} sessionId={FOOTER_SESSION} />,
    {
      width: 80,
      height: 3,
    },
  )
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("run state unreadable: checkout lookup")
  expect(setup.captureCharFrame()).toContain("permission was denied")
  expect(harness.load).not.toHaveBeenCalled()
  expect(harness.work).not.toHaveBeenCalled()
  expect(harness.resolveRoot).toHaveBeenCalledTimes(1)

  harness.tick()
  await setup.renderOnce()
  expect(harness.resolveRoot).toHaveBeenCalledTimes(2)
  expect(harness.load).toHaveBeenCalledWith("repo", FOOTER_SESSION)
  expect(harness.work.mock.calls[0]?.[0]).toBe("repo")
  expect(setup.captureCharFrame()).toContain("3/8")
  expect(setup.captureCharFrame()).not.toContain("unreadable")
})

test("with no run live the footer shows the view's band line where the bar would be", async () => {
  const harness = bandHarness()
  const footer = await mountFooter(harness)
  const frame = footer.captureCharFrame()
  expect(frame).toContain("#128 Usage chart")
  expect(frame).toContain("read")
  expect(frame).toContain("0 of 4 sub-items read")
  expect(frame).not.toContain("3/8")
  expect(harness.work).toHaveBeenCalledWith("session-root", expect.anything())
})

test("the footer's look never asks the tracker: it hands the tracker's work over as none", async () => {
  const harness = bandHarness()
  await mountFooter(harness)
  const sources = harness.work.mock.calls[0]?.[1] ?? {}
  expect("work" in sources).toBe(true)
  expect(sources.work).toBeUndefined()
})

test("a work that needs a person is a band line too, in the view's words", async () => {
  const footer = await mountFooter(bandHarness(scenarioView("an approval that waits")))
  expect(footer.captureCharFrame()).toContain("needs you: approve the plan")
})

test("a view with no block draws no band", async () => {
  const quiet = footerHarness()
  quiet.load.mockResolvedValue(undefined)
  quiet.work.mockResolvedValue(NOTHING_RUNNING)
  const footer = await mountFooter(quiet)
  expect(footer.captureCharFrame().trim()).toBe("")
})

test("a view that cannot be read draws nothing and no error", async () => {
  const broken = footerHarness()
  broken.load.mockResolvedValue(undefined)
  broken.work.mockRejectedValue(new Error("the tracker is down"))
  const footer = await mountFooter(broken)
  expect(footer.captureCharFrame().trim()).toBe("")
})

test("a run the footer reads shows its progress bar, and its work is looked at all the same", async () => {
  const harness = footerHarness()
  harness.load.mockResolvedValue(INITIAL_PROGRESS)
  harness.work.mockResolvedValue(scenarioView("a reading"))
  setup = await testRender(
    () => <FactoryProgress context={harness.context} sessionId={FOOTER_SESSION} />,
    FRAME_SIZE,
  )
  await setup.renderOnce()
  await pollUntil(() => harness.work.mock.calls.length > 0, POLL)
  await Bun.sleep(POLL.intervalMs * 2)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8")
  expect(setup.captureCharFrame()).not.toContain("#128 Usage chart")
  expect(harness.work).toHaveBeenCalledTimes(1)
})

test("shows fresh live counts beside a damaged checkpoint's plan and cause", async () => {
  const harness = footerHarness()
  const checkpointError = "0001-history: the checkpoint is invalid"
  harness.load.mockResolvedValueOnce({ ...INITIAL_PROGRESS, checkpointErrors: [checkpointError] })
  const footer = await mountFooter(harness)
  expect(footer.captureCharFrame()).toContain(`3/8 · checkpoint unreadable: ${checkpointError}`)

  harness.tick()
  await footer.renderOnce()
  expect(footer.captureCharFrame()).toContain("3/8")
  expect(footer.captureCharFrame()).not.toContain(checkpointError)
})

test("a run that appears replaces the band with its bar", async () => {
  const harness = bandHarness()
  const footer = await mountFooter(harness)
  expect(footer.captureCharFrame()).toContain("#128 Usage chart")
  harness.load.mockResolvedValue(INITIAL_PROGRESS)
  harness.tick()
  await Bun.sleep(POLL.intervalMs * 2)
  await footer.renderOnce()
  expect(footer.captureCharFrame()).toContain("3/8")
  expect(footer.captureCharFrame()).not.toContain("#128 Usage chart")
})

test("the footer looks at the work once in a few seconds, on its one timer", async () => {
  const harness = bandHarness()
  await mountFooter(harness)
  harness.tick()
  harness.tick()
  await Bun.sleep(POLL.intervalMs * 2)
  expect(harness.work).toHaveBeenCalledTimes(1)
  await pollAfterThrottle(harness)
  expect(harness.work).toHaveBeenCalledTimes(2)
})

test("a left press on the band toggles the run panel", async () => {
  const harness = bandHarness(scenarioView("an approval that waits"))
  const footer = await mountFooter(harness)
  // The approval needs a person and was left by an earlier session, so it opens nothing by itself.
  expect(harness.panel.opens).toEqual([])
  await footer.mockMouse.click(BAND_CELL.x, BAND_CELL.y, MouseButton.LEFT)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
  await footer.mockMouse.click(BAND_CELL.x, BAND_CELL.y, MouseButton.LEFT)
  expect(harness.panel.closes).toBe(1)
})

test("work that is not a run opens the panel once, and closing it is not undone by the next poll", async () => {
  const harness = bandHarness()
  const footer = await mountFooter(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
  expect(await pollUntil(() => harness.focused.length > 0, POLL)).toBe(true)
  harness.context.ui.panel.close()
  await pollAfterThrottle(harness)
  await pollAfterThrottle(harness)
  await footer.renderOnce()
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
})

test("work seen at rest is forgotten, so the next work opens the panel again", async () => {
  const harness = bandHarness()
  await mountFooter(harness)
  harness.work.mockResolvedValue(NOTHING_RUNNING)
  await pollAfterThrottle(harness)
  harness.work.mockResolvedValue(scenarioView("a reading"))
  harness.context.ui.panel.close()
  await pollAfterThrottle(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME, RUN_PANEL_NAME])
})

test("another panel that is open is never replaced by work that starts", async () => {
  const harness = bandHarness()
  harness.panel.active = { name: "makina-dashboard" }
  await mountFooter(harness)
  expect(harness.panel.opens).toEqual([])
})

test("open memory is scoped per checkout so switching repositories does not overwrite seen reasons", async () => {
  const harness = bandHarness()
  await mountFooter(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
  harness.panel.closeInHost()
  const { openRunPanelAtLook } = await import("../src/runPanel.ts")
  openRunPanelAtLook(harness.context, ["0009-other|needs"], { scope: "repo-b" })
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
  openRunPanelAtLook(harness.context, scenarioView("a reading").opens, { scope: "session-root" })
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
})

test("footerPoll retains active cadence across kept work ticks while work stays active", async () => {
  const { IDLE_REFRESH_INTERVAL_MS, REFRESH_INTERVAL_MS, startFooterPoll } = await import(
    "../src/footerPoll.ts"
  )
  const { WORKING_VIEW } = await import("./tuiProgressFixture.ts")
  const { spyOn } = await import("bun:test")
  const gitRepositoryModule = await import("@makina/core/gitRepository.ts")
  const factoryProgressModule = await import("@makina/core/factoryProgress.ts")
  const nowViewLoadModule = await import("@makina/core/nowViewLoad.ts")
  const delays: number[] = []
  let tickHandler: (() => void) | undefined
  spyOn(globalThis, "setTimeout").mockImplementation(
    new Proxy(globalThis.setTimeout, {
      apply(_target, _receiver, args: unknown[]) {
        const [handler, delay] = args
        if (delay === REFRESH_INTERVAL_MS || delay === IDLE_REFRESH_INTERVAL_MS) {
          delays.push(delay)
          tickHandler = handler as () => void
          return { ref: () => undefined, unref: () => undefined }
        }
        return Reflect.apply(globalThis.setTimeout, globalThis, args)
      },
    }),
  )
  spyOn(gitRepositoryModule, "tryRepositoryRoot").mockResolvedValue("repo")
  spyOn(factoryProgressModule, "loadFactoryProgress").mockResolvedValue(undefined)
  spyOn(nowViewLoadModule, "loadNowView").mockResolvedValue(WORKING_VIEW as never)
  const stop = startFooterPoll("repo", "session-1", {
    progress: () => undefined,
    work: () => undefined,
  })
  try {
    expect(await pollUntil(() => delays.length > 0, POLL)).toBe(true)
    tickHandler?.()
    expect(await pollUntil(() => delays.length >= 2, POLL)).toBe(true)
    expect(delays).toEqual([REFRESH_INTERVAL_MS, REFRESH_INTERVAL_MS])
  } finally {
    stop()
  }
})

test("footer retries a non-repository lookup and reads the newly created checkout on its next poll", async () => {
  const directory = "repo/packages/app"
  const harness = footerHarness(() => directory)
  harness.resolveRoot.mockResolvedValueOnce(undefined).mockResolvedValue("repo")
  setup = await mountFooter(harness)
  expect(harness.load).toHaveBeenLastCalledWith(directory, FOOTER_SESSION)
  harness.tick()
  await setup.renderOnce()
  expect(harness.resolveRoot).toHaveBeenCalledTimes(2)
  expect(harness.load).toHaveBeenLastCalledWith("repo", FOOTER_SESSION)
})
