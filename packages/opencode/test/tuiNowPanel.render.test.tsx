/**
 * The run panel's drawing of the Now view, rendered through the real OpenTUI runtime at a wide width and
 * at the 33-column reference, for each state the view has: its words, and that no line is wider than the
 * panel. The panel's poll serves each state's inputs, which the real `nowView` turns into the view.
 */

import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test"
import { displayWidth } from "@makina/core/dashboardWaveLabels.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { NowViewInputs } from "@makina/core/nowViewInputs.ts"
import { NOW } from "@makina/core/test/nowViewFixture.ts"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { elevenReadersInputs, NARROW, SCENARIOS, WIDE, WIDTHS } from "./nowPanelScenarios.ts"
import {
  captureSidebarPoll,
  serveNowInputs,
  sidebarClaim,
  sidebarContext,
  waitForFrame,
} from "./tuiSidebarFixture.ts"

/** The modules whose reads each test serves. */
const dashboardModule = await import("@makina/core/dashboard.ts")

const HEIGHT = 70

/** The names of the rail of a reading, in order, however the panel spaces them. */
const RAIL_NAMES = /read\s+approve\s+implement\s+gates\s+closed/u

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  setSystemTime()
  mock.restore()
})

/** Renders the run panel at `width` over the inputs the poll will read. */
async function renderPanel(width: number, inputs: NowViewInputs): Promise<TestRendererSetup> {
  setSystemTime(new Date(NOW))
  captureSidebarPoll()
  spyOn(dashboardModule, "checkoutRoot").mockResolvedValue("repo")
  serveNowInputs().mockResolvedValue(inputs)
  const claim = sidebarClaim(sidebarContext("repo"))
  setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
    width,
    height: HEIGHT,
  })
  return setup
}

/** The inputs of the scenario called `name`. */
function scenario(name: string): NowViewInputs {
  const found = SCENARIOS.find((candidate) => candidate.name === name)
  if (found === undefined) {
    throw new Error(`No scenario is called ${name}`)
  }
  return found.make()
}

const approval = () => scenario("an approval that waits")
const failed = () => scenario("a failed run")
const implementing = () => scenario("an implementing run")

/** The columns of the widest line of `frame`, ignoring the blanks that end each line. */
function widest(frame: string): number {
  return Math.max(...frame.split("\n").map((line) => displayWidth(line.trimEnd())))
}

test.each(SCENARIOS.flatMap((entry) => WIDTHS.map((width) => ({ ...entry, width }))))(
  "the run panel draws $name at $width columns",
  async ({ make, needles, width }) => {
    const frame = await waitForFrame(await renderPanel(width, make()), [...needles])
    expect(widest(frame)).toBeLessThanOrEqual(width)
    expect(frame).toContain("Makina")
  },
)

test("a reading with eleven readers at work shows the item's block, its rail at read and a row per reader", async () => {
  const frame = await waitForFrame(await renderPanel(WIDE, elevenReadersInputs()), [
    "#128 Usage chart",
    "Reading",
    "11 sub-items",
  ])
  expect(frame).not.toContain("Nothing is running")
  expect(frame).toContain("working")
  expect(frame).toMatch(RAIL_NAMES)
  expect(frame).toContain("#200 Part 1")
  expect(frame).toContain("#210 Part 11")
})

test("an approval's action is a dim command under its card, with no button and no Plans or Queue tab", async () => {
  const frame = await waitForFrame(await renderPanel(WIDE, approval()), [
    "/makina-approve plans/usage",
  ])
  expect(frame).not.toContain("[ approve ]")
  expect(frame).not.toContain("Plans")
  expect(frame).not.toContain("Queue")
})

test("a failed run names the command that resumes it and what a person presses to retry, and draws no stop", async () => {
  const frame = await waitForFrame(await renderPanel(WIDE, failed()), [
    "/makina-implement 0001-a",
    "press t",
  ])
  expect(frame).not.toContain("stop")
  expect(widest(frame)).toBeLessThanOrEqual(WIDE)
})

test("a panel at the 33-column reference keeps agent rows and drops the track", async () => {
  const frame = await waitForFrame(await renderPanel(NARROW, implementing()), [
    "reviewer",
    "step 1 of 3",
  ])
  expect(frame).not.toContain("develop ✓")
  expect(frame).toContain("lint")
})
