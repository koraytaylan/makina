import { expect, test } from "bun:test"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { dashboardPaneTree, FOOTER_TEXT } from "../src/claude/dashboardPaneView.tsx"
import { SPINNER } from "../src/claude/paneDraw.ts"
import { MAX_PANE_ROWS } from "../src/claude/paneModel.ts"
import { SUMMARY_ARGUMENT_HINT, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import { dashboardTask, numberedPlan, planFixture } from "./claudeDashboardPaneFixtures.ts"
import { drawnText, RECORDING_ELEMENTS } from "./claudeModUiHarness.ts"

/** The pane width the draw tests lay out for, and the narrow one the cut test uses. */
const COLUMNS = 40
const NARROW_COLUMNS = 10
/** The refresh tick count the spinner test draws at. */
const FRAME = 3

/** The header lines of an idle pane, before its summary line. */
const IDLE_HEADER = ["⬢ Makina", "○ idle"]

/** The drawn plan row of the numbered plan, with the status and progress the draw tests give it. */
function numberedPlanRow(index: number): string {
  return `· 000${index}-plan (Plan ${index}): Pending; run running; progress 0/1 tasks`
}

test("a pane whose model has not loaded yet draws the loading line", () => {
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, undefined))).toEqual([
    "Loading the Makina dashboard...",
  ])
})

test("a pane whose model could not be read draws that line alone", () => {
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, "unreadable"))).toEqual(["unreadable"])
})

test("an empty checkout draws the idle header, the no-plans text under PLANS and the footer naming the stop command", () => {
  const model = dashboardPaneModel([])
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model))).toEqual([
    ...IDLE_HEADER,
    "idle; no run is live; 0 plans.",
    "PLANS ",
    "0",
    "No Makina plans in this checkout yet.",
    FOOTER_TEXT,
  ])
  expect(FOOTER_TEXT).toBe("/makina-stop stops every run")
})

/** The progress bar, counter and tally a 40-column pane draws for one done, one running and one waiting task. */
const LIVE_BAR_AND_TALLY = [
  "███████████",
  "██████████",
  "░░░░░░░░░░",
  " 1/3",
  " 33%",
  "✓ 1 ",
  "done",
  "● 1 ",
  "running",
  "○ 1 ",
  "to do",
]

/** The WAITING and DONE groups, the plan section, the event section and the footer of the same pane. */
const LIVE_REST = [
  "WAITING ",
  "1",
  "○ ",
  "T2",
  " Next",
  "",
  "DONE ",
  "1",
  "✓ ",
  "T1",
  " Done",
  "",
  "PLANS ",
  "1",
  "· 0001-add-widget (Add widget): Pending; run running; progress 0/1 tasks",
  "RECENT ",
  "1",
  "· T3 started",
  FOOTER_TEXT,
]

test("a live run draws the spinner of the tick, its run row, the bar and tally, and its tasks in RUNNING, WAITING and DONE", () => {
  const model = dashboardPaneModel(
    [
      planFixture({
        execution: "running",
        tasks: [
          dashboardTask({ id: "T1", title: "Done", status: "done" }),
          dashboardTask({ id: "T2", title: "Next", status: "todo" }),
          dashboardTask({ id: "T3", title: "Now", status: "in_progress", stage: "develop" }),
        ],
      }),
    ],
    { events: ["T3 started"] },
  )
  const spin = SPINNER[FRAME]
  expect(
    drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model, { frame: FRAME, columns: COLUMNS })),
  ).toEqual([
    "⬢ Makina",
    `${spin} running`,
    "1 run live; 1 plan.",
    "· 0001-add-widget; run running; progress 0/1 tasks",
    ...LIVE_BAR_AND_TALLY,
    "RUNNING ",
    "1",
    `${spin} `,
    "T3",
    " Now",
    "develop",
    ...LIVE_REST,
  ])
})

test("planning rows draw under PLANNING while the planning spins the header", () => {
  const model = dashboardPaneModel([], { planning: { phase: "discovering" } })
  const drawn = drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model))
  expect(drawn.slice(0, 2)).toEqual(["⬢ Makina", `${SPINNER[0]} running`])
  expect(drawn).toContain("PLANNING ")
  expect(drawn).toContain("· Planning: discovering how to split the work")
})

test("a narrow pane cuts a task's title to the room its id and details leave", () => {
  const title = "a task title far longer than the narrow pane"
  const model = dashboardPaneModel([
    planFixture({
      execution: "running",
      tasks: [dashboardTask({ id: "T1", title, stage: "review" })],
    }),
  ])
  const drawn = drawnText(
    dashboardPaneTree(RECORDING_ELEMENTS, model, { frame: 0, columns: NARROW_COLUMNS }),
  )
  const cut = drawn.find((line) => line.startsWith(" a task"))
  expect(cut?.endsWith("…")).toBe(true)
  expect(cut?.length).toBeLessThan(title.length)
})

test("rows past the cap draw the overflow line under the plans and after the run rows", () => {
  const plans = Array.from({ length: MAX_PANE_ROWS + 1 }, (_, index) =>
    numberedPlan(index + 1, { execution: "running" }),
  )
  const drawn = drawnText(dashboardPaneTree(RECORDING_ELEMENTS, dashboardPaneModel(plans)))
  const pointer = `/${SUMMARY_COMMAND_NAME} ${SUMMARY_ARGUMENT_HINT} lists them as text.`
  const plansAt = drawn.indexOf("PLANS ")
  expect(drawn.slice(plansAt + 2, plansAt + 2 + MAX_PANE_ROWS)).toEqual(
    Array.from({ length: MAX_PANE_ROWS }, (_, index) => numberedPlanRow(index + 1)),
  )
  expect(drawn[plansAt + 2 + MAX_PANE_ROWS]).toBe(`1 plan not shown; ${pointer}`)
  expect(drawn).toContain(`1 run not shown; ${pointer}`)
})
