/** The plan rows' start, resume, stop and blocked actions: which plan gets which, their wire, and their buttons. */
import { expect, test } from "bun:test"
import { canRequestStop, offeredForImplementation } from "@makina/core/dashboardRun.ts"
import {
  type DashboardPlan,
  RUN_STATE_LABELS,
  type RunStateLabel,
} from "@makina/core/dashboardTypes.ts"
import {
  dashboardPaneTree,
  FOOTER_TEXT,
  type PaneShown,
  PLAN_PRESS_HINT_TEXT,
} from "../src/dashboardPaneView.tsx"
import {
  PANE_DIGEST_CHARACTERS,
  PANE_REASON_CHARACTERS,
  PANE_TEXT_CHARACTERS,
} from "../src/paneFields.ts"
import {
  actionCells,
  PLAN_ACTION_LABELS,
  planCells,
  planColumns,
  planNameRoom,
} from "../src/panePlanDraw.ts"
import {
  encodePanePlanPage,
  PANE_PLAN_ACTIONS,
  type PanePlan,
  parsePanePlanPage,
} from "../src/panePlanModel.ts"
import { planRow } from "../src/panePlans.ts"
import {
  descendingPlans,
  paneModelOf,
  planFixture,
  plansTab,
  shownOf,
} from "./claudeDashboardPaneFixtures.ts"
import {
  drawnForm,
  drawnForms,
  drawnText,
  RECORDING_ELEMENTS,
  RECORDING_PRESSABLE_ELEMENTS,
} from "./claudeModUiHarness.ts"
import { paneNowOf } from "./claudePaneNowLayout.ts"
import { implementingView } from "./claudePaneNowScenes.ts"

/** A body wide enough for every column. */
const WIDE = 100
/** A digest as the wire spells one. */
const DIGEST = "a".repeat(PANE_DIGEST_CHARACTERS)

/** The action the row of `overrides` on the fixture plan carries. */
function actionOf(overrides: Partial<DashboardPlan>): PanePlan["action"] {
  return planRow(planFixture(overrides)).action
}

test("a plan with no run starts, an ended run resumes, and a live or unverified run stops", () => {
  expect(actionOf({})).toBe("start")
  expect(actionOf({ execution: "stopped" })).toBe("resume")
  expect(actionOf({ execution: "failed" })).toBe("resume")
  expect(actionOf({ execution: "interrupted" })).toBe("resume")
  expect(actionOf({ execution: "running" })).toBe("stop")
  expect(actionOf({ execution: "repairing" })).toBe("stop")
  expect(actionOf({ execution: "lock unverified", lockError: "owner unknown" })).toBe("stop")
})

/** What keeps the fixture plan from starting, as the dashboard reads it. */
const BLOCKERS = ["0000-base is 'todo'", "0000-other: no plan directory at docs/plans/0000-other"]

test("a plan its dependencies keep from starting or resuming is blocked, and a press is told why", () => {
  const { slug } = planFixture()
  for (const execution of ["not started", "stopped", "failed"] as const) {
    expect(planRow(planFixture({ execution, dependencyBlockers: BLOCKERS }))).toMatchObject({
      action: "blocked",
      blocked: `${slug} cannot start yet: ${BLOCKERS.join("; ")}`,
    })
  }
  expect(actionOf({ execution: "running", dependencyBlockers: BLOCKERS })).toBe("stop")
  expect(actionOf({ execution: "complete", dependencyBlockers: BLOCKERS })).toBeUndefined()
  expect(actionOf({ execution: "stop requested", dependencyBlockers: BLOCKERS })).toBe("blocked")
  expect(planRow(planFixture()).blocked).toBeUndefined()
  const long = planRow(planFixture({ dependencyBlockers: ["x".repeat(PANE_REASON_CHARACTERS)] }))
  expect(long.blocked?.length).toBe(PANE_REASON_CHARACTERS)
})

test("a stopping, landed, completed, proposed or unreadable plan, or a cut slug, gets no action", () => {
  expect(actionOf({ execution: "stop requested" })).toBeUndefined()
  expect(actionOf({ execution: "complete" })).toBeUndefined()
  expect(actionOf({ status: "completed" })).toBeUndefined()
  expect(actionOf({ staged: true, planningBranch: "plans/widget" })).toBeUndefined()
  expect(actionOf({ staged: true, invalidRecord: true, checkpointError: "bad" })).toBeUndefined()
  expect(actionOf({ execution: "failed", checkpointError: "bad" })).toBeUndefined()
  expect(actionOf({ execution: "running", checkpointError: "bad" })).toBe("stop")
  const long = "9".repeat(PANE_TEXT_CHARACTERS + 1)
  expect(actionOf({ slug: long })).toBeUndefined()
  expect(actionOf({ slug: long, execution: "running" })).toBeUndefined()
})

test("a start or resume is offered exactly where a bare implement offers the plan, and a stop where a stop is useful", () => {
  const executions: RunStateLabel[] = [
    "not started",
    "running",
    "repairing",
    "starting",
    "stop requested",
    "stopped",
    "failed",
    "interrupted",
    "complete",
    "in review",
    "lock unverified",
    "unreadable",
  ]
  // Every label a run can show is judged here, so a state added later cannot be missed.
  expect(new Set(executions)).toEqual(
    new Set([...Object.values(RUN_STATE_LABELS), "not started", "unreadable"]),
  )
  const variants: Partial<DashboardPlan>[] = [
    {},
    { status: "completed" },
    { staged: true },
    { checkpointError: "bad" },
    { dependencyBlockers: BLOCKERS },
  ]
  const plans = executions.flatMap((execution) =>
    variants.map((overrides) => planFixture({ execution, ...overrides })),
  )
  const isBlocked = (plan: (typeof plans)[number]) =>
    plan.dependencyBlockers !== undefined &&
    plan.execution !== "complete" &&
    plan.execution !== "in review"
  for (const plan of plans) {
    expect(planRow(plan).action === "stop").toBe(canRequestStop(plan))
  }
  for (const plan of plans.filter(isBlocked)) {
    // A blocked plan is explained whatever its other state would offer, except a landed one or one in review.
    expect(planRow(plan).action === "blocked").toBe(canRequestStop(plan) === false)
  }
  for (const plan of plans.filter((candidate) => !isBlocked(candidate))) {
    const { action } = planRow(plan)
    const offered = !canRequestStop(plan) && offeredForImplementation(plan)
    expect(action === "start" || action === "resume").toBe(offered)
  }
})

test("every action survives its page's encoding, and an unknown action refuses the page", () => {
  const rows = PANE_PLAN_ACTIONS.map(
    (action): PanePlan => ({
      state: "waiting",
      slug: action,
      status: "todo",
      action,
      ...(action === "blocked" && { blocked: "waits on 0000-base" }),
    }),
  )
  const page = { digest: DIGEST, start: 0, rows }
  expect(parsePanePlanPage(encodePanePlanPage(page))).toEqual(page)
  for (const action of ["restart", "", 1, null]) {
    const refused = { ...page, rows: [{ state: "waiting", slug: "x", status: "todo", action }] }
    expect(parsePanePlanPage(JSON.stringify(refused))).toBeUndefined()
  }
})

test("a blocked reason travels exactly with a blocked action and within its bound, else the page is refused", () => {
  const blocked = { state: "waiting", slug: "x", status: "todo", action: "blocked" }
  const refusedRows = [
    blocked,
    { ...blocked, blocked: 1 },
    { ...blocked, blocked: "x".repeat(PANE_REASON_CHARACTERS + 1) },
    { ...blocked, action: "start", blocked: "why" },
    { state: "waiting", slug: "x", status: "todo", blocked: "why" },
  ]
  for (const row of refusedRows) {
    const page = { digest: DIGEST, start: 0, rows: [row] }
    expect(parsePanePlanPage(JSON.stringify(page))).toBeUndefined()
  }
  const bounded = { ...blocked, blocked: "x".repeat(PANE_REASON_CHARACTERS) }
  const page = { digest: DIGEST, start: 0, rows: [bounded] }
  expect(parsePanePlanPage(JSON.stringify(page))?.rows).toMatchObject([bounded])
})

/** Rows with each action and one with none. */
const ACTION_ROWS: readonly PanePlan[] = [
  { state: "running", slug: "0004-live", status: "running", progress: "1/2", action: "stop" },
  { state: "stopped", slug: "0003-paused", status: "stopped", progress: "1/3", action: "resume" },
  { state: "waiting", slug: "0002-new", status: "todo", action: "start" },
  {
    state: "waiting",
    slug: "0002-later",
    status: "todo",
    action: "blocked",
    blocked: "0002-later cannot start yet: 0002-new is 'todo'",
  },
  { state: "done", slug: "0001-done", status: "complete", progress: "2/2" },
]

test("the action column is the widest button drawn, reserved in the name's room, and zero without buttons", () => {
  const drawn = planColumns(ACTION_ROWS, WIDE, true)
  const plain = planColumns(ACTION_ROWS, WIDE, false)
  expect(drawn.action).toBe(`[ ${PLAN_ACTION_LABELS.blocked} ]`.length)
  expect(plain.action).toBe(0)
  expect(planNameRoom(drawn, WIDE)).toBe(planNameRoom(plain, WIDE) - "  ".length - drawn.action)
  expect(planColumns([ACTION_ROWS[4] as PanePlan], WIDE, true).action).toBe(0)
})

test("with buttons every row's right side ends at the same cell, and without them nothing changes", () => {
  const columns = planColumns(ACTION_ROWS, WIDE, true)
  const widths = ACTION_ROWS.map((row) => {
    const { status, rest } = planCells(row, columns)
    return status.length + rest.length + actionCells(row)
  })
  expect(new Set(widths).size).toBe(1)
  const plain = planColumns(ACTION_ROWS, WIDE, false)
  expect(planCells(ACTION_ROWS[2] as PanePlan, plain)).toEqual({
    status: "todo".padEnd("complete".length),
    rest: `  ${" ".repeat("1/2".length)}`,
  })
})

/** A pane at rest holding `rows`. */
function paneWith(rows: readonly PanePlan[]): PaneShown {
  const model = paneModelOf(descendingPlans(rows.length))
  return shownOf({ ...model, plans: { ...model.plans, rows } })
}

/** The buttons the plan rows draw, which the tab strip's buttons are not among. */
function planButtons(tree: unknown): Record<string, unknown>[] {
  return drawnForms(tree).filter((props) => String(props.key).startsWith("plan-"))
}

test("a row with an action draws its keyed button, a press runs the view's handler, and the footer says so", () => {
  const pressed: PanePlan[] = []
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, paneWith(ACTION_ROWS), {
    frame: 0,
    columns: WIDE,
    detail: plansTab(),
    planAction: (plan) => pressed.push(plan),
  })
  expect(planButtons(tree).map((props) => [props.key, props.label, props.variant])).toEqual([
    ["plan-0004-live-stop", "stop", undefined],
    ["plan-0003-paused-resume", "resume", "primary"],
    ["plan-0002-new-start", "start", "primary"],
    ["plan-0002-later-blocked", "blocked", undefined],
  ])
  const press = drawnForm(tree, "plan-0002-new-start").onPress as () => void
  press()
  expect(pressed).toEqual([ACTION_ROWS[2] as PanePlan])
  expect(drawnText(tree).at(-1)).toBe(PLAN_PRESS_HINT_TEXT)
})

test("without a Button or a handler no row draws a button, and the footer names no press", () => {
  const model = paneWith(ACTION_ROWS)
  const view = { frame: 0, columns: WIDE, detail: plansTab() }
  const unhandled = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, model, view)
  expect(planButtons(unhandled)).toEqual([])
  const buttonless = dashboardPaneTree(RECORDING_ELEMENTS, model, { ...view, planAction: () => 0 })
  for (const tree of [unhandled, buttonless]) {
    const text = drawnText(tree)
    expect(text).not.toContain(PLAN_PRESS_HINT_TEXT)
    expect(text).not.toContain(FOOTER_TEXT)
  }
})

test("while work is under way the plan buttons' hint and the stop command share the footer, the stop command last", () => {
  const shown: PaneShown = { ...paneWith(ACTION_ROWS), now: paneNowOf(implementingView()) }
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shown, {
    frame: 0,
    columns: WIDE,
    detail: plansTab(),
    planAction: () => undefined,
  })
  expect(drawnText(tree).at(-1)).toBe(`${PLAN_PRESS_HINT_TEXT} · ${FOOTER_TEXT}`)
})
