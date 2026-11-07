/** The pane model's plan index: every plan in the dashboard's order, its digest and its strict parse. */
import { expect, test } from "bun:test"
import { MAX_COMMAND_TEXT_CHARS } from "../src/claude/bridgeProtocol.ts"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { PANE_DIGEST_CHARACTERS, PANE_TEXT_CHARACTERS } from "../src/claude/paneFields.ts"
import { encodePaneModel, parsePaneModel } from "../src/claude/paneModel.ts"
import {
  dashboardTask,
  descendingPlans,
  modelJsonWith,
  numberedPlan,
  planFixture,
} from "./claudeDashboardPaneFixtures.ts"

/** Plans past every row cap the pane ever had, which all stay listed. */
const MANY_PLANS = 30
/** A digest as the wire spells one. */
const DIGEST = "a".repeat(PANE_DIGEST_CHARACTERS)
/** A value no text field takes. */
const NOT_TEXT = 7

/** A pane model as JSON with its plan index replaced. */
function withPlans(value: unknown): string {
  const [plan] = descendingPlans(1, { execution: "running", tasks: [dashboardTask()] })
  return modelJsonWith("plans", value, plan)
}

test("a live run is a plan row with its state, progress and run time, and the model runs", () => {
  const model = dashboardPaneModel([
    planFixture({ execution: "running", elapsedMs: 90_000 }),
    numberedPlan(2),
  ])
  expect(model.header).toBe("1 run live; 2 plans.")
  expect(model.plans.rows[0]).toEqual({
    state: "running",
    slug: "0001-add-widget",
    title: "Add widget",
    status: "running",
    progress: "0/1 tasks",
    elapsed: "1m 30s",
    action: "stop",
  })
  expect(model.plans.rows).toHaveLength(2)
  expect(model.state).toBe("running")
})

test("every plan is a row in the order the dashboard loaded them, live or not, and none is counted away", () => {
  const plans = descendingPlans(MANY_PLANS)
  const live = [{ ...plans[0], execution: "running" as const }, ...plans.slice(1)]
  const model = dashboardPaneModel(live)
  expect(model.plans.total).toBe(MANY_PLANS)
  expect(model.plans.rows.map((row) => row.slug)).toEqual(plans.map((plan) => plan.slug))
  expect(model.plans.rows[0]?.state).toBe("running")
})

test("the digest names the rows: a changed row changes it, and the same rows keep it", () => {
  const [plan] = descendingPlans(1)
  const { digest } = dashboardPaneModel([plan]).plans
  expect(dashboardPaneModel([plan]).plans.digest).toBe(digest)
  expect(dashboardPaneModel([{ ...plan, progress: "1/1 tasks" }]).plans.digest).not.toBe(digest)
})

test("a model's reply carries the plan index and never its rows", () => {
  const model = dashboardPaneModel(descendingPlans(MANY_PLANS))
  const encoded = encodePaneModel(model)
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  expect(parsePaneModel(encoded)?.plans).toEqual({
    total: MANY_PLANS,
    digest: model.plans.digest,
    rows: [],
  })
})

test("a plan index that breaks its shape refuses the whole model", () => {
  const index = { total: 1, digest: DIGEST, rows: [] }
  for (const text of [
    withPlans({ rows: [] }),
    withPlans({ ...index, rows: ["row"] }),
    withPlans({ ...index, rows: [{ state: "done", slug: "s", status: "done" }] }),
    withPlans({ ...index, rows: NOT_TEXT }),
    withPlans({ ...index, total: -1 }),
    withPlans({ ...index, total: 1.5 }),
    withPlans({ ...index, digest: DIGEST.toUpperCase() }),
    withPlans({ ...index, digest: `${DIGEST}0` }),
    withPlans({ ...index, empty: "y".repeat(PANE_TEXT_CHARACTERS + 1) }),
    withPlans({ ...index, empty: NOT_TEXT }),
    withPlans({ ...index, overflow: "x" }),
  ]) {
    expect(parsePaneModel(text)).toBeUndefined()
  }
  expect(parsePaneModel(withPlans(index))?.plans).toEqual(index)
})
