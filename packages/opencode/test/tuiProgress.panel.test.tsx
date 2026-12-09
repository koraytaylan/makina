/**
 * The footer's progress bar and the wide run panel: a run's first live poll opens the panel
 * once, handing keyboard focus back to the prompt, and a left click on the bar toggles it.
 */

import { afterEach, expect, mock, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { MouseButton } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { FactoryProgress } from "../src/factoryProgressView.tsx"
import { RUN_PANEL_NAME } from "../src/runPanel.ts"
import { FOOTER_SESSION, footerHarness, INITIAL_PROGRESS } from "./tuiProgressFixture.ts"

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  mock.restore()
})

const FRAME_SIZE = { width: 80, height: 3 }
const FOCUS_POLL = { attempts: 50, intervalMs: 5 }
const FOCUS_COMMAND = "pane.focus.left"
const BAR_CELL = { x: 4, y: 0 }

const SUBAGENT_SESSION = "subagent"

/** Let the host settle a navigation before the footer reads the route, as a person's return would. */
const afterTick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** Render the footer for one session and let its first poll land. */
async function mountFooter(harness: ReturnType<typeof footerHarness>): Promise<TestRendererSetup> {
  setup = await testRender(
    () => <FactoryProgress context={harness.context} sessionId={FOOTER_SESSION} />,
    FRAME_SIZE,
  )
  await setup.renderOnce()
  return setup
}

/** Whether the first poll was made and its result drawn, so an assertion of absence follows a poll that landed. */
async function firstPollDrawn(
  harness: ReturnType<typeof footerHarness>,
  renderer: TestRendererSetup,
): Promise<boolean> {
  const polled = await pollUntil(() => harness.load.mock.calls.length > 0, FOCUS_POLL)
  return (
    polled &&
    (await pollUntil(async () => {
      await renderer.renderOnce()
      return renderer.captureCharFrame().includes("3/8")
    }, FOCUS_POLL))
  )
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
  expect(await firstPollDrawn(harness, await mountFooter(harness))).toBe(true)
  expect(harness.panel.opens).toEqual([])
})

test("the dashboard panel being open is never replaced by the run panel", async () => {
  const harness = footerHarness()
  harness.panel.active = { name: "makina-dashboard" }
  expect(await firstPollDrawn(harness, await mountFooter(harness))).toBe(true)
  expect(harness.panel.opens).toEqual([])
  expect(harness.panel.active).toEqual({ name: "makina-dashboard" })
})

test("clicking the progress bar closes the open panel and opens it again", async () => {
  const harness = footerHarness()
  const renderer = await mountFooter(harness)
  await renderer.renderOnce()
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])

  await renderer.mockMouse.click(BAR_CELL.x, BAR_CELL.y)
  await renderer.renderOnce()
  expect(harness.panel.closes).toBe(1)

  await renderer.mockMouse.click(BAR_CELL.x, BAR_CELL.y)
  await renderer.renderOnce()
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME, RUN_PANEL_NAME])
})

test("the progress bar shows no panel marker", async () => {
  const harness = footerHarness()
  const renderer = await mountFooter(harness)
  await renderer.renderOnce()
  expect(renderer.captureCharFrame()).not.toContain("panel")
})

test("only a left click toggles the panel", async () => {
  const harness = footerHarness()
  const renderer = await mountFooter(harness)
  await renderer.mockMouse.click(BAR_CELL.x, BAR_CELL.y, MouseButton.RIGHT)
  await renderer.renderOnce()
  expect(harness.panel.closes).toBe(0)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
})

/** Drill into a subagent's session and back, remounting the footer as the host does per session. */
async function leaveAndReturn(harness: ReturnType<typeof footerHarness>): Promise<void> {
  harness.panel.navigate(SUBAGENT_SESSION)
  await setup?.renderOnce()
  await setup?.dispose()
  harness.panel.navigate(FOOTER_SESSION)
  await mountFooter(harness)
}

test("the host closing the panel on leaving the session does not stop it opening again on return", async () => {
  const harness = footerHarness()
  await mountFooter(harness)
  harness.panel.navigate(SUBAGENT_SESSION)
  expect(harness.panel.active).toBeUndefined()
  await leaveAndReturn(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME, RUN_PANEL_NAME])
  expect(harness.panel.active).toEqual({ name: RUN_PANEL_NAME, [SESSION_ID_FIELD]: FOOTER_SESSION })
  expect(await pollUntil(() => harness.focused.length > 1, FOCUS_POLL)).toBe(true)
})

test("a panel closed from the footer bar stays closed after leaving the session and returning", async () => {
  const harness = footerHarness()
  const renderer = await mountFooter(harness)
  await renderer.mockMouse.click(BAR_CELL.x, BAR_CELL.y)
  await renderer.renderOnce()
  await leaveAndReturn(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
  expect(harness.panel.active).toBeUndefined()
})

test("a panel the host closed while its session was shown stays closed after leaving and returning", async () => {
  const harness = footerHarness()
  await mountFooter(harness)
  harness.panel.closeInHost()
  await setup?.renderOnce()
  await afterTick()
  await leaveAndReturn(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
  expect(harness.panel.active).toBeUndefined()
})

test("the host closing the panel as it leaves the session does not stop it opening again on return", async () => {
  const harness = footerHarness()
  await mountFooter(harness)
  harness.panel.closeAndNavigate(SUBAGENT_SESSION)
  await afterTick()
  await setup?.dispose()
  harness.panel.navigate(FOOTER_SESSION)
  await mountFooter(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME, RUN_PANEL_NAME])
  expect(harness.panel.active).toEqual({ name: RUN_PANEL_NAME, [SESSION_ID_FIELD]: FOOTER_SESSION })
})

test("a footer that stays mounted reopens the panel on every return from a subagent", async () => {
  const harness = footerHarness()
  harness.load.mockImplementation((_root, sessionId) => {
    if (sessionId === FOOTER_SESSION) {
      return Promise.resolve(INITIAL_PROGRESS)
    }
    return Promise.resolve(undefined)
  })
  const [shown, setShown] = createSignal(FOOTER_SESSION)
  setup = await testRender(
    () => <FactoryProgress context={harness.context} sessionId={shown()} />,
    FRAME_SIZE,
  )
  await setup.renderOnce()
  const roundTrip = async (): Promise<void> => {
    harness.panel.navigate(SUBAGENT_SESSION)
    setShown(SUBAGENT_SESSION)
    await afterTick()
    await pollAgain(harness)
    harness.panel.navigate(FOOTER_SESSION)
    setShown(FOOTER_SESSION)
    await pollAgain(harness)
  }
  await roundTrip()
  await roundTrip()
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME, RUN_PANEL_NAME, RUN_PANEL_NAME])
  expect(harness.panel.active).toEqual({ name: RUN_PANEL_NAME, [SESSION_ID_FIELD]: FOOTER_SESSION })
})

test("a run that is no longer live does not reopen the panel on return", async () => {
  const harness = footerHarness()
  await mountFooter(harness)
  harness.load.mockResolvedValue({ ...INITIAL_PROGRESS, phase: "landed", completed: 8 })
  await leaveAndReturn(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
  expect(harness.panel.active).toBeUndefined()
})

test("another panel opened while away is never replaced on return", async () => {
  const harness = footerHarness()
  await mountFooter(harness)
  harness.panel.navigate(SUBAGENT_SESSION)
  await setup?.dispose()
  harness.panel.active = { name: "makina-dashboard", [SESSION_ID_FIELD]: FOOTER_SESSION }
  harness.panel.navigate(FOOTER_SESSION)
  await mountFooter(harness)
  expect(harness.panel.opens).toEqual([RUN_PANEL_NAME])
  expect(harness.panel.active).toEqual({
    name: "makina-dashboard",
    [SESSION_ID_FIELD]: FOOTER_SESSION,
  })
})
