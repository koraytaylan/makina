/** The pane model's plan index: every plan in the dashboard's order, its digest and its strict parse. */
import { expect, test } from "bun:test"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import {
  PANE_DIGEST_CHARACTERS,
  PANE_FIELD_CHARACTERS,
  PANE_TEXT_CHARACTERS,
} from "../src/paneFields.ts"
import { encodePaneModel, parsePaneModel } from "../src/paneModel.ts"
import { MAX_LIVE_PLAN_METRICS } from "../src/panePlanModel.ts"
import {
  dashboardTask,
  descendingPlans,
  modelJsonWith,
  numberedPlan,
  paneModelOf,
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
  const model = paneModelOf([
    planFixture({ execution: "running", elapsedMs: 90_000 }),
    numberedPlan(2),
  ])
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
  expect(model.now.counts).toEqual({ plans: 2 })
})

test("every plan is a row in the order the dashboard loaded them, live or not, and none is counted away", () => {
  const plans = descendingPlans(MANY_PLANS)
  const live = [{ ...plans[0], execution: "running" as const }, ...plans.slice(1)]
  const model = paneModelOf(live)
  expect(model.plans.total).toBe(MANY_PLANS)
  expect(model.plans.rows.map((row) => row.slug)).toEqual(plans.map((plan) => plan.slug))
  expect(model.plans.rows[0]?.state).toBe("running")
})

test("the digest names the rows: a changed row changes it, and the same rows keep it", () => {
  const [plan] = descendingPlans(1)
  const { digest } = paneModelOf([plan]).plans
  expect(paneModelOf([plan]).plans.digest).toBe(digest)
  expect(paneModelOf([{ ...plan, progress: "1/1 tasks" }]).plans.digest).not.toBe(digest)
})

test("a model's reply carries the plan index and never its rows", () => {
  const model = paneModelOf(descendingPlans(MANY_PLANS))
  const encoded = encodePaneModel(model)
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  expect(parsePaneModel(encoded)?.plans).toEqual({
    total: MANY_PLANS,
    digest: model.plans.digest,
    rows: [],
  })
})

test("too many live values for the head fall back to paging with the exact list digest", () => {
  const progress = '"'.repeat(PANE_FIELD_CHARACTERS)
  const model = paneModelOf(
    descendingPlans(MAX_LIVE_PLAN_METRICS, { execution: "running", progress }),
  )
  expect(model.plans.live?.metrics).toHaveLength(MAX_LIVE_PLAN_METRICS)
  const encoded = encodePaneModel(model)
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  const parsed = parsePaneModel(encoded)
  expect(parsed?.plans.digest).toBe(model.plans.digest)
  expect(parsed?.plans.live).toBeUndefined()
  const larger = paneModelOf(descendingPlans(MAX_LIVE_PLAN_METRICS + 1, { execution: "running" }))
  expect(larger.plans.live).toBeUndefined()
})

test("malformed or out-of-order live metrics refuse the head", () => {
  const metric = { index: 0, elapsed: "15s" }
  const index = { total: 2, digest: DIGEST, rows: [] }
  for (const metrics of [
    [],
    [metric, metric],
    [{ index: 1 }, metric],
    [{ index: -1 }],
    [{ index: index.total }],
    [{ index: 0.5 }],
    [{ ...metric, tokens: NOT_TEXT }],
    [{ ...metric, progress: "x".repeat(PANE_FIELD_CHARACTERS + 1) }],
    [{ ...metric, action: "start" }],
  ]) {
    expect(parsePaneModel(withPlans({ ...index, live: { base: DIGEST, metrics } }))).toBeUndefined()
  }
  expect(
    parsePaneModel(withPlans({ ...index, live: { base: "invalid", metrics: [metric] } })),
  ).toBeUndefined()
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
