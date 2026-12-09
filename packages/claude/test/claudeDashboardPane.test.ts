/** The pane model the engine sends: its plan index, its Now head, their bounds and what the mod refuses. */
import { expect, test } from "bun:test"
import { MAX_NOW_FAILURES } from "@makina/core/nowViewBounds.ts"
import { MAX_COMMAND_TEXT_CHARS } from "../src/bridgeProtocol.ts"
import { PANE_FIELD_CHARACTERS, PANE_TEXT_CHARACTERS } from "../src/paneFields.ts"
import { encodePaneModel, parsePaneModel } from "../src/paneModel.ts"
import { paneNowParts } from "../src/paneNow.ts"
import { panePlanDigest } from "../src/panePlans.ts"
import {
  IDLE_NOW_HEAD,
  idleNowHead,
  modelJsonWith,
  numberedPlan,
  paneHead,
  paneModelOf,
  planFixture,
} from "./claudeDashboardPaneFixtures.ts"
import { watchingView } from "./claudePaneNowScenes.ts"

/** The length of the over-long titles and quote runs the bound tests build. */
const LONG_TEXT_LENGTH = 400
/** How many plans the quote-heavy encoding test builds. */
const QUOTED_PLAN_COUNT = 12
/** A value of the wrong type for a field of text. */
const NOT_TEXT = 7

/** A pane model as JSON with one field replaced, for the refusal tests. */
function withField(field: string, value: unknown): string {
  return modelJsonWith(field, value, planFixture())
}

test("an empty checkout's model is the idle head and an empty plan index naming the missing plans", () => {
  expect(paneModelOf([])).toEqual({
    now: IDLE_NOW_HEAD,
    plans: {
      total: 0,
      digest: panePlanDigest([]),
      rows: [],
      empty: "No Makina plans in this checkout yet.",
    },
  })
})

test("every plan is a row of the index, in the order the plans were loaded, and the index counts them all", () => {
  const model = paneModelOf([numberedPlan(1), numberedPlan(2), planFixture({ slug: "0003-gate" })])
  expect(model.plans.total).toBe(model.plans.rows.length)
  expect(model.plans.rows.map((row) => row.slug)).toEqual(["0001-plan", "0002-plan", "0003-gate"])
  expect(model.plans.empty).toBeUndefined()
})

test("every plan row is one bounded line, however long or multi-line its title is", () => {
  const title = `line one\nline "two" ${"x".repeat(LONG_TEXT_LENGTH)}`
  const [row] = paneModelOf([planFixture({ title, execution: "running" })]).plans.rows
  expect(row?.title ?? "").not.toContain("\n")
  expect((row?.title ?? "").length).toBeLessThanOrEqual(PANE_TEXT_CHARACTERS)
})

test("a pane model survives encoding and parsing, its plan rows left to their pages", () => {
  const model = paneModelOf([planFixture({ execution: "running", elapsedMs: 5000 })])
  expect(parsePaneModel(encodePaneModel(model))).toEqual(paneHead(model))
  expect(paneHead(model).plans.rows).toEqual([])
})

test("a model at its heaviest, whose every text is characters JSON escapes, still fits one bridge reply", () => {
  const quotes = '"'.repeat(LONG_TEXT_LENGTH)
  const view = watchingView()
  const parts = paneNowParts(
    { ...view, hint: quotes, failures: Array.from({ length: MAX_NOW_FAILURES }, () => quotes) },
    { head: { title: quotes, more: 0, note: quotes }, items: [] },
    () => undefined,
  )
  const plans = Array.from({ length: QUOTED_PLAN_COUNT }, (_, index) =>
    numberedPlan(index + 1, { title: quotes }),
  )
  const model = { ...paneModelOf(plans), now: parts.head }
  const encoded = encodePaneModel(model)
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
  expect(parsePaneModel(encoded)).toEqual(paneHead(model))
})

test("a lone surrogate in a text is made well formed, so no escape of it reaches the wire", () => {
  const lone = "\uD800".repeat(LONG_TEXT_LENGTH)
  const parts = paneNowParts(
    { ...watchingView(), hint: lone },
    { head: { title: "", more: 0 }, items: [] },
    () => undefined,
  )
  const encoded = encodePaneModel({ ...paneModelOf([]), now: parts.head })
  expect(encoded).not.toContain("\\ud800")
  expect(encoded.length).toBeLessThanOrEqual(MAX_COMMAND_TEXT_CHARS)
})

test("a reply that is not a pane model is refused, whatever its shape", () => {
  const overlong = "y".repeat(PANE_TEXT_CHARACTERS + 1)
  const longField = "f".repeat(PANE_FIELD_CHARACTERS + 1)
  const refused = [
    "not json",
    "[]",
    "null",
    withField("extra", true),
    withField("now", "idle"),
    withField("now", { ...IDLE_NOW_HEAD, state: "sleeping" }),
    withField("now", { ...IDLE_NOW_HEAD, hint: NOT_TEXT }),
    withField("now", { ...IDLE_NOW_HEAD, extra: 1 }),
    withField("now", { ...IDLE_NOW_HEAD, digest: longField }),
    withField("plans", "rows"),
    withField("plans", { ...paneHead(paneModelOf([])).plans, total: -1 }),
    withField("plans", { ...paneHead(paneModelOf([])).plans, empty: NOT_TEXT }),
    withField("plans", { ...paneHead(paneModelOf([])).plans, digest: overlong }),
    JSON.stringify({ now: IDLE_NOW_HEAD }),
    JSON.stringify({ plans: paneHead(paneModelOf([])).plans }),
    JSON.stringify({ header: "h", planning: { rows: [] } }),
  ]
  for (const text of refused) {
    expect(parsePaneModel(text), text).toBeUndefined()
  }
  expect(parsePaneModel(withField("now", idleNowHead(1)))?.now.counts).toEqual({ plans: 1 })
})
