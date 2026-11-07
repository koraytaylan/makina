/** The pane's line cuts and its header while the conversation's planning works. */
import { expect, test } from "bun:test"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { PANE_TEXT_CHARACTERS } from "../src/claude/paneFields.ts"
import { dashboardTask, numberedPlan, planFixture } from "./claudeDashboardPaneFixtures.ts"

/** The length of the over-long title the cut test builds. */
const LONG_TEXT_LENGTH = 800

test("a row over the bound keeps its start and ends in a cut mark, never a middle omission", () => {
  const title = `Start of the title ${"w".repeat(LONG_TEXT_LENGTH)} end of the title`
  const [row] = dashboardPaneModel([planFixture()], { events: [title] }).events.rows
  expect(row).toHaveLength(PANE_TEXT_CHARACTERS)
  expect(row).toContain("Start of the title")
  expect(row).not.toContain("end of the title")
  expect(row).not.toContain("omitted")
  expect(row.endsWith("…")).toBe(true)
})

test("the header says planning, not idle, while the conversation's planning works and no run is live", () => {
  const plans = [numberedPlan(1)]
  expect(dashboardPaneModel(plans, { planning: { phase: "discovering" } }).header).toBe(
    "planning; no run is live; 1 plan.",
  )
  expect(
    dashboardPaneModel(plans, { planning: { phase: "ready", branch: "plans/widget" } }).header,
  ).toBe("idle; no run is live; 1 plan.")
  expect(
    dashboardPaneModel([numberedPlan(1, { execution: "running", tasks: [dashboardTask()] })], {
      planning: { phase: "deciding" },
    }).header,
  ).toBe("1 run live; 1 plan.")
})
