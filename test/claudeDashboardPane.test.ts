import { expect, test } from "bun:test"
import { MAX_COMMAND_TEXT_CHARS } from "../src/claude/bridgeProtocol.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import {
  encodePaneModel,
  MAX_PANE_ROWS,
  PANE_TEXT_CHARACTERS,
  parsePaneModel,
} from "../src/claude/paneModel.ts"
import { SUMMARY_ARGUMENT_HINT, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import { numberedPlan, planFixture } from "./claudeDashboardPaneFixtures.ts"

/** The length of the over-long titles and quote runs the bound tests build. */
const LONG_TEXT_LENGTH = 400
/** How many plans the quote-heavy encoding test builds, past the row cap. */
const QUOTED_PLAN_COUNT = 12
/** The run row of the 90 second run the test fixes: its run time reads as the summary words it. */
const RUN_ROW = "0001-add-widget; run running; progress 0/1 tasks; elapsed 1m 30s"
/** A row count the reply tests send as a non-string row. */
const NOT_A_ROW = 7

test("an empty checkout's model names the missing plans and the missing live run", () => {
  expect(dashboardPaneModel([])).toEqual({
    header: "makina: idle; no run is live; 0 plans.",
    plans: { rows: [], empty: "No Makina plans in this checkout yet." },
    runs: { rows: [], empty: "No run is live." },
  })
})

test("a plan with no live run gets a plan row, and the run section says no run is live", () => {
  const model = dashboardPaneModel([planFixture()])
  expect(model.header).toBe("makina: idle; no run is live; 1 plan.")
  expect(model.plans.rows).toEqual([
    "0001-add-widget (Add widget): Pending; run not started; progress 0/1 tasks",
  ])
  expect(model.plans.empty).toBeUndefined()
  expect(model.runs).toEqual({ rows: [], empty: "No run is live." })
})

test("a live run gets a run row with its state, progress and run time, and the header counts it", () => {
  const model = dashboardPaneModel([
    planFixture({ execution: "running", elapsedMs: 90_000 }),
    numberedPlan(2),
  ])
  expect(model.header).toBe("makina: 1 run live; 2 plans.")
  expect(model.runs.rows).toHaveLength(1)
  expect(model.runs.rows[0]).toBe(RUN_ROW)
  expect(model.runs.empty).toBeUndefined()
})

test("rows past the row cap are counted in the overflow line, not drawn", () => {
  const plans = Array.from({ length: MAX_PANE_ROWS + 1 }, (_, index) => numberedPlan(index + 1))
  const model = dashboardPaneModel(plans)
  expect(model.plans.rows).toHaveLength(MAX_PANE_ROWS)
  expect(model.plans.overflow).toBe(
    `1 plan not shown; /${SUMMARY_COMMAND_NAME} ${SUMMARY_ARGUMENT_HINT} lists them as text.`,
  )
})

test("every row is one bounded line, however long or multi-line its title is", () => {
  const title = `line one\nline "two" ${"x".repeat(LONG_TEXT_LENGTH)}`
  const model = dashboardPaneModel([planFixture({ title, execution: "running" })])
  const rows = [...model.plans.rows, ...model.runs.rows]
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) {
    expect(row).not.toContain("\n")
    expect(row.length).toBeLessThanOrEqual(PANE_TEXT_CHARACTERS)
  }
})

test("the encoded model fits the bridge reply cap when the plan title is all quote characters JSON escapes", () => {
  const quotes = '"'.repeat(LONG_TEXT_LENGTH)
  const plans = Array.from({ length: QUOTED_PLAN_COUNT }, (_, index) =>
    numberedPlan(index + 1, { title: quotes, execution: "running", elapsedMs: 1000 }),
  )
  const encoded = encodePaneModel(dashboardPaneModel(plans))
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  expect(parsePaneModel(encoded)?.plans.rows).toHaveLength(MAX_PANE_ROWS)
})

test("a lone surrogate in a plan title is made well formed, so the model still fits the bridge reply cap", () => {
  const lone = "\uD800".repeat(LONG_TEXT_LENGTH)
  const plans = Array.from({ length: QUOTED_PLAN_COUNT }, (_, index) =>
    numberedPlan(index + 1, { title: lone, execution: "running", elapsedMs: 1000 }),
  )
  const encoded = encodePaneModel(dashboardPaneModel(plans))
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  // JSON escapes a lone surrogate as six characters, so an escape means the row was not made well formed.
  expect(encoded).not.toContain("\\ud800")
  const rows = parsePaneModel(encoded)?.plans.rows ?? []
  expect(rows).toHaveLength(MAX_PANE_ROWS)
  expect(rows.every((row) => row.isWellFormed())).toBe(true)
  expect(rows[0]).toContain("\uFFFD")
})

test("a pane model survives encoding and parsing unchanged", () => {
  const model = dashboardPaneModel([planFixture({ execution: "running", elapsedMs: 5000 })])
  expect(parsePaneModel(encodePaneModel(model))).toEqual(model)
})

test("a reply that is not a pane model is refused, whatever its shape", () => {
  const overlong = "y".repeat(PANE_TEXT_CHARACTERS + 1)
  const tooMany = Array.from({ length: MAX_PANE_ROWS + 1 }, () => "row")
  const refused = [
    "not json",
    "[]",
    JSON.stringify({ header: 1, plans: { rows: [] }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: tooMany }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [overlong] }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [] }, runs: { rows: [NOT_A_ROW] } }),
    JSON.stringify({ header: overlong, plans: { rows: [] }, runs: { rows: [] } }),
    JSON.stringify({ header: NOT_A_ROW, plans: { rows: [] }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [], empty: overlong }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [], empty: NOT_A_ROW }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [], overflow: overlong }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [], overflow: NOT_A_ROW }, runs: { rows: [] } }),
    JSON.stringify({ header: "h", plans: { rows: [] }, runs: { rows: [], empty: overlong } }),
    JSON.stringify({ header: "h", plans: { rows: [] }, runs: { rows: [], overflow: NOT_A_ROW } }),
  ]
  for (const text of refused) {
    expect(parsePaneModel(text)).toBeUndefined()
  }
})
