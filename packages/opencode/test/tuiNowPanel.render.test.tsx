/**
 * The run panel's drawing of the Now view, rendered through the real OpenTUI runtime at a wide width and
 * at the 33-column reference, for each state the view has: its words, and that no line is wider than the
 * panel. The panel's poll serves each state's inputs, which the real `nowView` turns into the view.
 */

import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test"
import { displayWidth } from "@makina/core/displayWidth.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { NowViewInputs } from "@makina/core/nowViewInputs.ts"
import { NOW, inputs as nowInputs, plan, saved, task } from "@makina/core/test/nowViewFixture.ts"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import {
  autoRestInputs,
  autoRunInputs,
  elevenReadersInputs,
  forWatchInputs,
  NARROW,
  SCENARIOS,
  WIDE,
  WIDTHS,
} from "./nowPanelScenarios.ts"
import {
  captureSidebarPoll,
  serveNowInputs,
  sidebarClaim,
  sidebarContext,
  waitForFrame,
} from "./tuiSidebarFixture.ts"

/** The modules whose reads each test serves. */
const gitRepositoryModule = await import("@makina/core/gitRepository.ts")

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
  spyOn(gitRepositoryModule, "tryRepositoryRoot").mockResolvedValue("repo")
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

test("an approval's actions are lines of a label and the command under its card, with no Plans or Queue tab", async () => {
  const frame = await waitForFrame(await renderPanel(WIDE, approval()), [
    "▸ approve  /makina-approve plans/usage",
    "▸ open the plan  /makina",
  ])
  expect(frame).not.toContain("[ approve ]")
  expect(frame).not.toContain("Plans")
  expect(frame).not.toContain("Queue")
})

test("a failed run offers its resume and its retry as typed commands, and the retry is no dashboard recipe", async () => {
  const frame = await waitForFrame(await renderPanel(WIDE, failed()), [
    "▸ resume  /makina-implement 0001-a",
    "▸ retry 02  /makina-retry-task 0001-a t2",
  ])
  expect(frame).not.toContain("press t")
  expect(frame).not.toContain("select it")
  expect(frame).not.toContain("▸ stop")
  expect(widest(frame)).toBeLessThanOrEqual(WIDE)
})

test("a block's stop is drawn under its head", async () => {
  const frame = await waitForFrame(await renderPanel(WIDE, implementing()), [
    "▸ stop  /makina-stop-plan 0001-a",
  ])
  expect(widest(frame)).toBeLessThanOrEqual(WIDE)
})

test.each(WIDTHS)("verification totals fit the run panel at %i columns", async (width) => {
  const data = nowInputs({
    plans: [
      plan("0001-a", {
        execution: "running",
        checkpoint: saved("0001-a", {
          phase: "running",
          verification: {
            scans: 8,
            scanMs: 9000,
            inputMs: 3200,
            lookupMs: 1100,
            commands: 3,
            commandMs: 120_000,
            reused: 5,
            waitMs: 4000,
          },
        }),
        tasks: [task("t1")],
      }),
    ],
  })
  const frame = await waitForFrame(await renderPanel(width, data), [
    "VERIFICATION AT LAST SAVE",
    "Checkout scans 8 · 9s",
    "Inputs 3s · lookup 1s",
    "Gate commands 3 · 2m 0s",
    "Reused 5 · slot wait 4s",
  ])
  expect(widest(frame)).toBeLessThanOrEqual(width)
})

test("a row's url is drawn under it", async () => {
  const frame = await waitForFrame(await renderPanel(WIDE, scenario("a plan in review")), [
    "Request #41",
    "https://forge.example/41",
  ])
  expect(frame).toContain("▸ check it now  /makina-implement 0001-a")
})

test("an item between steps is listed under waiting for the watch with its detail and its action line", async () => {
  const frame = await waitForFrame(await renderPanel(WIDE, forWatchInputs()), [
    "WAITING FOR THE WATCH",
    "#1 Issue 1",
    "its reading was interrupted",
    "nothing takes it while the watch is off",
    "▸ continue  /makina-implement 1",
  ])
  expect(widest(frame)).toBeLessThanOrEqual(WIDE)
})

test("auto mode with nothing else under way is the header's state and the rest text says it once", async () => {
  const frame = await waitForFrame(await renderPanel(WIDE, autoRestInputs()), [
    "○ auto",
    "Auto mode is on",
  ])
  expect(frame.split("Auto mode is on").length).toBe(2)
})

test("auto mode's line stays under the header while a run is under way", async () => {
  const frame = await waitForFrame(await renderPanel(WIDE, autoRunInputs()), [
    " working",
    "Auto mode is on",
  ])
  expect(frame.split("Auto mode is on").length).toBe(2)
})

test("a panel at the 33-column reference keeps agent rows and drops the track", async () => {
  const frame = await waitForFrame(await renderPanel(NARROW, implementing()), [
    "reviewer",
    "step 1 of 3",
  ])
  expect(frame).not.toContain("develop ✓")
  expect(frame).toContain("lint")
})
