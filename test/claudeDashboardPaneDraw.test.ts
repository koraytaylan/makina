import { expect, test } from "bun:test"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { dashboardPaneTree } from "../src/claude/dashboardPaneView.tsx"
import { MAX_PANE_ROWS } from "../src/claude/paneModel.ts"
import { SUMMARY_ARGUMENT_HINT, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import { drawnText, RECORDING_ELEMENTS } from "./claudeBridgeHarness.ts"
import { numberedPlan, planFixture } from "./claudeDashboardPaneFixtures.ts"

/** The drawn run row of the numbered plan, which the draw tests build with the same overrides. */
function numberedRunRow(index: number): string {
  return `000${index}-plan; run running; progress 0/1 tasks`
}

/** The drawn plan row of the numbered plan, with the status and progress the draw tests give it. */
function numberedPlanRow(index: number): string {
  return `000${index}-plan (Plan ${index}): Pending; run running; progress 0/1 tasks`
}

test("the pane draws a live run's row under the runs heading", () => {
  const model = dashboardPaneModel([planFixture({ execution: "running" })])
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model))).toEqual([
    "makina: 1 run live; 1 plan.",
    "Plans",
    "0001-add-widget (Add widget): Pending; run running; progress 0/1 tasks",
    "Runs",
    "0001-add-widget; run running; progress 0/1 tasks",
  ])
})

test("a pane whose model has not loaded yet draws the loading line", () => {
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, undefined))).toEqual([
    "Loading the Makina dashboard...",
  ])
})

test("an empty checkout draws the no-plans text and the no-run text under their headings", () => {
  const model = dashboardPaneModel([])
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model))).toEqual([
    "makina: idle; no run is live; 0 plans.",
    "Plans",
    "No Makina plans in this checkout yet.",
    "Runs",
    "No run is live.",
  ])
})

test("rows past the cap draw the overflow line under each section, after the rows shown", () => {
  const plans = Array.from({ length: MAX_PANE_ROWS + 1 }, (_, index) =>
    numberedPlan(index + 1, { execution: "running" }),
  )
  const model = dashboardPaneModel(plans)
  const shownPlans = Array.from({ length: MAX_PANE_ROWS }, (_, index) => numberedPlanRow(index + 1))
  const shownRuns = Array.from({ length: MAX_PANE_ROWS }, (_, index) => numberedRunRow(index + 1))
  const pointer = `/${SUMMARY_COMMAND_NAME} ${SUMMARY_ARGUMENT_HINT} lists them as text.`
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model))).toEqual([
    `makina: ${MAX_PANE_ROWS + 1} runs live; ${MAX_PANE_ROWS + 1} plans.`,
    "Plans",
    ...shownPlans,
    `1 plan not shown; ${pointer}`,
    "Runs",
    ...shownRuns,
    `1 run not shown; ${pointer}`,
  ])
})
