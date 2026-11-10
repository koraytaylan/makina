/**
 * The footer's progress bar and the wide run panel: a run's first live poll opens the panel
 * once, handing keyboard focus back to the prompt, and a left click on the bar toggles it.
 */

import { afterEach, expect, mock, test } from "bun:test"
import { MouseButton } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { FactoryProgress } from "../src/opencode/factoryProgressView.tsx"
import { RUN_PANEL_NAME } from "../src/opencode/runPanel.ts"
import { pollUntil } from "./timing.ts"
import { footerHarness, INITIAL_PROGRESS } from "./tuiProgressFixture.ts"

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  mock.restore()
})

const FRAME_SIZE = { width: 80, height: 3 }
const FOCUS_POLL = { attempts: 50, intervalMs: 5 }
const FOCUS_COMMAND = "pane.focus.left"
const OPEN_MARKER = "\u25be panel"
const CLOSED_MARKER = "\u25b8 panel"
const BAR_CELL = { x: 4, y: 0 }

/** Render the footer for one session and let its first poll land. */
async function mountFooter(harness: ReturnType<typeof footerHarness>): Promise<TestRendererSetup> {
  setup = await testRender(
    () => <FactoryProgress context={harness.context} sessionId="first" />,
    FRAME_SIZE,
  )
  await setup.renderOnce()
  return setup
}

/** Run one more poll and render its result. */
async function pollAgain(harness: ReturnType<typeof footerHarness>): Promise<void> {
  harness.tick()
  await setup?.renderOnce()
  await setup?.renderOnce()
}

test("a run's first live poll opens the run panel and hands focus back to the prompt", async () => {
  const harness = footerHarness()
  await mountFooter(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
  expect(await pollUntil(() => harness.focused.length > 0, FOCUS_POLL)).toBe(true)
  expect(harness.focused).toEqual([FOCUS_COMMAND])
})

test("closing the panel is not undone by the next poll of the same run", async () => {
  const harness = footerHarness()
  await mountFooter(harness)
  harness.context.ui.panel.close()
  await pollAgain(harness)
  await pollAgain(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
})

test("a run seen at rest is forgotten, so the next run of the plan opens the panel again", async () => {
  const harness = footerHarness()
  await mountFooter(harness)
  harness.load.mockResolvedValue({ ...INITIAL_PROGRESS, phase: "landed", completed: 8 })
  await pollAgain(harness)
  harness.load.mockResolvedValue(INITIAL_PROGRESS)
  harness.context.ui.panel.close()
  await pollAgain(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME, RUN_PANEL_NAME])
})

test("a run that is not live never opens the panel", async () => {
  const harness = footerHarness()
  harness.load.mockResolvedValue({ ...INITIAL_PROGRESS, phase: "failed" })
  await mountFooter(harness)
  expect(harness.panel.opens).toEqual([])
})

test("the dashboard panel being open is never replaced by the run panel", async () => {
  const harness = footerHarness()
  harness.panel.active = { name: "makina-dashboard" }
  await mountFooter(harness)
  expect(harness.panel.opens).toEqual([])
  expect(harness.panel.active).toEqual({ name: "makina-dashboard" })
})

test("clicking the progress bar closes the open panel and opens it again", async () => {
  const harness = footerHarness()
  const renderer = await mountFooter(harness)
  await renderer.renderOnce()
  expect(renderer.captureCharFrame()).toContain(OPEN_MARKER)

  await renderer.mockMouse.click(BAR_CELL.x, BAR_CELL.y)
  await renderer.renderOnce()
  expect(harness.panel.closes).toBe(1)
  expect(renderer.captureCharFrame()).toContain(CLOSED_MARKER)

  await renderer.mockMouse.click(BAR_CELL.x, BAR_CELL.y)
  await renderer.renderOnce()
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME, RUN_PANEL_NAME])
  expect(renderer.captureCharFrame()).toContain(OPEN_MARKER)
})

test("only a left click toggles the panel", async () => {
  const harness = footerHarness()
  const renderer = await mountFooter(harness)
  await renderer.mockMouse.click(BAR_CELL.x, BAR_CELL.y, MouseButton.RIGHT)
  await renderer.renderOnce()
  expect(harness.panel.closes).toBe(0)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
})
