/** What a plan needs and what waits on it: the plan rows' fields, their wire, the line under a row, and the text summary. */
import { expect, test } from "bun:test"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { dashboardPaneTree } from "../src/dashboardPaneView.tsx"
import { dashboardSummaryPages } from "../src/dashboardSummary.ts"
import { PANE_DIGEST_CHARACTERS, PANE_TEXT_CHARACTERS } from "../src/paneFields.ts"
import { encodePanePlanPage, parsePanePlanPage } from "../src/panePlanModel.ts"
import { planRows } from "../src/panePlans.ts"
import { paneModelOf, planFixture, plansTab, shownOf } from "./claudeDashboardPaneFixtures.ts"
import { drawnText, RECORDING_ELEMENTS } from "./claudeModUiHarness.ts"

/** A value that is no text, sent where text belongs. */
const NOT_TEXT = 7
/** The body width the Plans tab is drawn at. */
const PLANS_COLUMNS = 80

/** The three plans of a chain: the base is done, the middle waits on it, the last waits on the middle. */
function chain(): DashboardPlan[] {
  return [
    planFixture({
      slug: "0005-last",
      dependencies: [
        { dep: "0001-base", state: "complete" },
        { dep: "0003-mid", state: "waiting", detail: "0003-mid is 'todo'" },
      ],
      dependencyBlockers: ["0003-mid is 'todo'"],
    }),
    planFixture({
      slug: "0003-mid",
      dependencies: [{ dep: "0001-base", state: "waiting", detail: "0001-base is 'todo'" }],
      dependencyBlockers: ["0001-base is 'todo'"],
    }),
    planFixture({ slug: "0001-base" }),
  ]
}

test("a row names what its plan needs with each need's mark, and the plans still waiting on it", () => {
  const rows = planRows(chain())
  expect(rows.map(({ slug, needs, frees }) => [slug, needs, frees])).toEqual([
    ["0005-last", "0001 ✓ · 0003 ○", undefined],
    ["0003-mid", "0001 ○", "0005"],
    ["0001-base", undefined, "0003"],
  ])
  expect(planRows([planFixture()])[0]).not.toHaveProperty("needs")
})

test("the fields survive the wire, and an overlong or non-text one is refused", () => {
  const digest = "a".repeat(PANE_DIGEST_CHARACTERS)
  const rows = planRows(chain())
  const page = { digest, start: 0, rows }
  expect(parsePanePlanPage(encodePanePlanPage(page))).toEqual(page)
  const tooLong = "y".repeat(PANE_TEXT_CHARACTERS + 1)
  for (const bad of [tooLong, NOT_TEXT]) {
    for (const field of ["needs", "frees"]) {
      const text = JSON.stringify({ ...page, rows: [{ ...rows[0], [field]: bad }] })
      expect(parsePanePlanPage(text)).toBeUndefined()
    }
  }
})

test("a plan with dependencies draws a line under its row: what it needs, then what it unblocks", () => {
  const drawn = drawnText(
    dashboardPaneTree(RECORDING_ELEMENTS, shownOf(paneModelOf(chain())), {
      frame: 0,
      columns: PLANS_COLUMNS,
      detail: plansTab(),
    }),
  )
  expect(drawn).toContain("needs 0001 ✓ · 0003 ○")
  expect(drawn).toContain("needs 0001 ○  ·  unblocks 0005")
  expect(drawn).toContain("unblocks 0003")
})

test("the text summary adds what a plan needs and what waits on it to its line, and none to a free plan", () => {
  const [page = ""] = dashboardSummaryPages(chain())
  const lines = page.split("\n")
  expect(lines.find((line) => line.startsWith("0005-last"))).toContain("needs 0001 ✓ · 0003 ○")
  expect(lines.find((line) => line.startsWith("0003-mid"))).toContain("needs 0001 ○; unblocks 0005")
  const base = lines.find((line) => line.startsWith("0001-base")) ?? ""
  expect(base).toContain("unblocks 0003")
  expect(base).not.toContain("needs")
})
