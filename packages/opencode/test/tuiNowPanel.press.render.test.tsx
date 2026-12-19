/**
 * A press on a card or row of the run panel's Now view: a task's opens its detail tab, the run's own
 * final gates and repair cards open one too, and a row that names no task does nothing.
 */

import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { NowViewInputs } from "@makina/core/nowViewInputs.ts"
import { NOW } from "@makina/core/test/nowViewFixture.ts"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { SCENARIOS, WIDE } from "./nowPanelScenarios.ts"
import {
  captureSidebarPoll,
  locate,
  serveNowInputs,
  sidebarClaim,
  sidebarContext,
  waitForFrame,
} from "./tuiSidebarFixture.ts"

const gitRepositoryModule = await import("@makina/core/gitRepository.ts")
const taskLogModule = await import("@makina/core/taskLogFile.ts")

/** Milliseconds a press is given to change the panel, when the test expects it not to. */
const SETTLE_MS = 50

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  setSystemTime()
  mock.restore()
})

/** Renders the panel over the inputs of the scenario `name`. */
async function renderScenario(name: string): Promise<TestRendererSetup> {
  const found = SCENARIOS.find((candidate) => candidate.name === name)
  if (found === undefined) {
    throw new Error(`No scenario is called ${name}`)
  }
  const served: NowViewInputs = found.make()
  setSystemTime(new Date(NOW))
  captureSidebarPoll()
  spyOn(gitRepositoryModule, "tryRepositoryRoot").mockResolvedValue("repo")
  spyOn(taskLogModule, "readTaskLog").mockResolvedValue([])
  serveNowInputs().mockResolvedValue(served)
  const claim = sidebarClaim(sidebarContext("repo"))
  setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
    width: WIDE,
    height: 60,
  })
  return setup
}

test("a press on a task card opens its detail beside the Now tab, and the tab strip names both", async () => {
  const panel = await renderScenario("an implementing run")
  const frame = await waitForFrame(panel, ["Task t3", "WORKING"])
  const card = locate(frame, "Task t3")
  await panel.mockMouse.click(card.x, card.y)
  const detail = await waitForFrame(panel, ["Now", "t3 ×", "LOG"])
  expect(detail).not.toContain("WORKING")
})

test("a press on the final gates card opens a detail tab for the run's own card", async () => {
  const panel = await renderScenario("final gates with a correction")
  const frame = await waitForFrame(panel, ["WORKING", "architect"])
  const card = locate(frame, "Final gates 0001-a")
  await panel.mockMouse.click(card.x, card.y)
  const detail = await waitForFrame(panel, ["integration ×", "LOG"])
  expect(detail).toContain("Final gates")
})

test("a press on a row that names no task does nothing", async () => {
  const panel = await renderScenario("a plan in review")
  const frame = await waitForFrame(panel, ["Request #41"])
  const row = locate(frame, "Request #41")
  await panel.mockMouse.click(row.x, row.y)
  await Bun.sleep(SETTLE_MS)
  const after = await waitForFrame(panel, ["Request #41"])
  expect(after).not.toContain("×")
})

test("a press on open its log of a failed run opens the failed task's detail tab", async () => {
  const panel = await renderScenario("a failed run")
  const frame = await waitForFrame(panel, ["open its log"])
  const action = locate(frame, "open its log")
  await panel.mockMouse.click(action.x, action.y)
  const detail = await waitForFrame(panel, ["Now", "t2 ×", "LOG"])
  expect(detail).toContain("Task t2")
})
