/** A plan in review on the Claude Code surfaces: its row's state, style, note and absent action, its wire and its summary line. */
import { expect, test } from "bun:test"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import { type DashboardPlan, RUN_STATE_LABELS } from "@makina/core/dashboardTypes.ts"
import { dashboardSummaryPages } from "../src/dashboardSummary.ts"
import { PANE_DIGEST_CHARACTERS } from "../src/paneFields.ts"
import { PLAN_STYLES } from "../src/panePlanDraw.ts"
import { encodePanePlanPage, PANE_PLAN_STATES, parsePanePlanPage } from "../src/panePlanModel.ts"
import { planRow } from "../src/panePlans.ts"
import { planFixture } from "./claudeDashboardPaneFixtures.ts"

const URL = "https://github.com/owner/name/pull/7"
/** Hex digits of a full SHA-1 object id. */
const SHA1_HEX_LENGTH = 40

/** The fixture plan, in review: its request delivered and awaiting a merge. */
function reviewPlan(overrides: Partial<DashboardPlan> = {}): DashboardPlan {
  const checkpoint: Checkpoint = {
    slug: "0001-add-widget",
    planDir: "docs/plans/0001-add-widget",
    baseBranch: "main",
    base: "c".repeat(SHA1_HEX_LENGTH),
    phase: "review",
    planBranch: "plan/0001-add-widget",
    integrationWorktree: "/tmp/wt",
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
    delivery: {
      forge: "github",
      number: 7,
      url: URL,
      branch: "plan/0001-add-widget",
      head: "a".repeat(SHA1_HEX_LENGTH),
      rounds: 0,
    },
  }
  return planFixture({ execution: RUN_STATE_LABELS.review, checkpoint, ...overrides })
}

test("a plan in review shows as in review, names the request it awaits and offers no action", () => {
  expect(planRow(reviewPlan())).toEqual({
    state: "review",
    slug: "0001-add-widget",
    title: "Add widget",
    status: "in review",
    progress: "0/1 tasks",
    note: `Awaiting the merge of ${URL}`,
  })
  const blocked = planRow(reviewPlan({ dependencyBlockers: ["0000-base is 'todo'"] }))
  expect(blocked.action).toBeUndefined()
  expect(blocked.blocked).toBeUndefined()
})

test("a plan in review is drawn calmly, in the waiting color, with a mark of its own", () => {
  expect(PLAN_STYLES.review).toEqual({ icon: "◎", color: "subtle" })
  expect(PLAN_STYLES.review.color).toBe(PLAN_STYLES.waiting.color)
})

test("a plan row in review survives its page's encoding", () => {
  const page = {
    digest: "a".repeat(PANE_DIGEST_CHARACTERS),
    start: 0,
    rows: [planRow(reviewPlan())],
  }
  expect(parsePanePlanPage(encodePanePlanPage(page))).toEqual(page)
})

test.each(Object.values(RUN_STATE_LABELS))(
  "a plan whose run is %s gets a wire state with a mark and a color",
  (execution) => {
    const { state } = planRow(planFixture({ execution }))
    expect(PANE_PLAN_STATES).toContain(state)
    expect(PLAN_STYLES[state].icon.length).toBeGreaterThan(0)
    expect(PLAN_STYLES[state].color.length).toBeGreaterThan(0)
  },
)

test("the text summary names a plan in review and the request it awaits, and no run as live", () => {
  const [page] = dashboardSummaryPages([reviewPlan()])
  expect(page).toContain("idle; no run is live; 1 plan.")
  expect(page).toContain(
    `0001-add-widget (Add widget): Pending; run in review; progress 0/1 tasks; Awaiting the merge of ${URL}`,
  )
})
