/** The plan table's styles and width arithmetic, and how the pane draws and places it. */
import { expect, test } from "bun:test"
import {
  dashboardPaneTree,
  FOOTER_TEXT,
  type PaneShown,
  PLAN_PRESS_HINT_TEXT,
} from "../src/dashboardPaneView.tsx"
import {
  PLAN_STYLES,
  type PlanColumns,
  planCells,
  planColumns,
  planName,
  planNameRoom,
} from "../src/panePlanDraw.ts"
import { PANE_PLAN_STATES, type PanePlan } from "../src/panePlanModel.ts"
import { PLANS_LOADING_TEXT } from "../src/panePlansView.tsx"
import {
  descendingPlans,
  paneHead,
  paneModelOf,
  planFixture,
  plansTab,
  shownOf,
} from "./claudeDashboardPaneFixtures.ts"
import {
  drawnElements,
  drawnText,
  RECORDING_ELEMENTS,
  RECORDING_PRESSABLE_ELEMENTS,
  RECORDING_STYLED_ELEMENTS,
} from "./claudeModUiHarness.ts"

/** The body widths the layout tests use: one wide enough for the detail column, one too narrow. */
const WIDE = 100
const NARROW = 60
/** A body too narrow for a row's columns and the width below the name's floor. */
const TINY = 30
const NAME_FLOOR = 8
/** Plans past every cap the pane ever had. */
const MANY_PLANS = 30
/** The width that exactly keeps half for the name of {@link LIVE_ROW}, and the next one down. */
const HALF_KEPT_WIDTH = 84
/** Columns of the table of {@link LIVE_ROW} with and without its detail column. */
const LIVE_COLUMNS: PlanColumns = { status: 7, progress: 10, detail: 17, action: 0 }

/** A live row with every field. */
const LIVE_ROW: PanePlan = {
  state: "running",
  slug: "0002-live",
  title: "A live plan",
  status: "running",
  progress: "2/10 tasks",
  elapsed: "1m 30s",
  tokens: "1.5k tok",
}

/** A resting row with the short fields only. */
const REST_ROW: PanePlan = { state: "waiting", slug: "0001-rest", status: "todo" }

/** The texts of a drawn pane's PLANS section, from its heading through its rows, excluding any footer line. */
function plansTexts(drawn: readonly string[]): string[] {
  const start = drawn.indexOf("PLANS ")
  const last = drawn.at(-1)
  if (last === FOOTER_TEXT || last === PLAN_PRESS_HINT_TEXT || last === "") {
    return drawn.slice(start, -1)
  }
  return drawn.slice(start)
}

test("each plan state has its own mark and a color", () => {
  const icons = PANE_PLAN_STATES.map((state) => PLAN_STYLES[state].icon)
  expect(new Set(icons).size).toBe(PANE_PLAN_STATES.length)
  expect(PLAN_STYLES.running).toEqual({ icon: "●", color: "suggestion" })
  expect(PLAN_STYLES.stopping).toEqual({ icon: "◼", color: "warning" })
  expect(PLAN_STYLES.done).toEqual({ icon: "✓", color: "success" })
  expect(PLAN_STYLES.failed).toEqual({ icon: "✗", color: "error" })
  expect(PLAN_STYLES.stopped).toEqual({ icon: "⏸", color: "warning" })
  expect(PLAN_STYLES.waiting).toEqual({ icon: "○", color: "subtle" })
  expect(PLAN_STYLES.pending).toEqual({ icon: "◇", color: "planMode" })
  expect(PLAN_STYLES.unknown).toEqual({ icon: "?", color: "warning" })
})

test("the table's columns are as wide as their widest rows, and a column no row has is zero", () => {
  expect(planColumns([LIVE_ROW, REST_ROW], WIDE, false)).toEqual(LIVE_COLUMNS)
  expect(planColumns([REST_ROW], WIDE, false)).toEqual({
    status: "todo".length,
    progress: 0,
    detail: 0,
    action: 0,
  })
  expect(planColumns([], WIDE, false)).toEqual({ status: 0, progress: 0, detail: 0, action: 0 })
})

test("the detail column shows only while the row keeps half the width for the name", () => {
  // The icon, the gap to the columns and two column gaps leave this room at exactly half.
  expect(planNameRoom(LIVE_COLUMNS, HALF_KEPT_WIDTH)).toBe(HALF_KEPT_WIDTH / 2)
  expect(planColumns([LIVE_ROW], HALF_KEPT_WIDTH, false).detail).toBe(LIVE_COLUMNS.detail)
  expect(planColumns([LIVE_ROW], HALF_KEPT_WIDTH - 1, false).detail).toBe(0)
  expect(planColumns([LIVE_ROW], NARROW, false)).toEqual({ ...LIVE_COLUMNS, detail: 0 })
})

test("the name's room counts only the columns drawn", () => {
  const gap = "  ".length
  const status = "todo".length
  const progress = "1/2".length
  const room = WIDE - "○ ".length - gap - status
  expect(planNameRoom({ status, progress: 0, detail: 0, action: 0 }, WIDE)).toBe(room)
  expect(planNameRoom({ status, progress, detail: 0, action: 0 }, WIDE)).toBe(room - gap - progress)
})

test("a row's right side pads to the columns, so rows of different widths line up", () => {
  const columns = planColumns([LIVE_ROW, REST_ROW], WIDE, false)
  const live = planCells(LIVE_ROW, columns)
  const rest = planCells(REST_ROW, columns)
  expect(live).toEqual({ status: "running", rest: "  2/10 tasks  1m 30s · 1.5k tok" })
  expect(rest.status).toBe("todo   ")
  expect(rest.rest).toBe(" ".repeat(live.rest.length))
  expect(planCells(LIVE_ROW, { ...columns, detail: 0 }).rest).toBe("  2/10 tasks")
  expect(planCells(REST_ROW, { status: "todo".length, progress: 0, detail: 0, action: 0 })).toEqual(
    {
      status: "todo",
      rest: "",
    },
  )
})

test("a plan's name is cut to its room, slug first, with the title in what is left", () => {
  expect(planName(LIVE_ROW, WIDE)).toEqual({ slug: "0002-live", title: " A live plan" })
  expect(planName(REST_ROW, WIDE)).toEqual({ slug: "0001-rest", title: "" })
  expect(planName(LIVE_ROW, "0002-live A".length + 1).title).toBe(" A…")
  expect(planName(LIVE_ROW, "0002-live".length)).toEqual({ slug: "0002-live", title: "" })
  expect(planName(LIVE_ROW, "0002-li".length + 1).slug).toBe("0002-li…")
})

test("a body too narrow for its columns still cuts a name no shorter than its floor", () => {
  const columns = planColumns([LIVE_ROW], TINY, false)
  expect(planNameRoom(columns, TINY)).toBeLessThan(NAME_FLOOR)
  expect(planName(LIVE_ROW, planNameRoom(columns, TINY)).slug).toBe("0002-li…")
})

/** The view of the Plans tab: its tab active, no detail open. */
function onPlans(columns: number) {
  return { frame: 0, columns, detail: plansTab() }
}

/** A pane at rest holding `rows`. */
function paneWith(rows: readonly PanePlan[]): PaneShown {
  const model = paneModelOf(descendingPlans(rows.length))
  return shownOf({ ...model, plans: { ...model.plans, rows } })
}

test("a table row draws its mark and status in its state's color, its slug bold, its title and columns dim", () => {
  const tree = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, paneWith([LIVE_ROW]), onPlans(WIDE))
  const styled = (text: string) =>
    drawnElements(tree).find((element) => element.children === text)?.props
  expect(styled("● ")).toMatchObject({ color: "suggestion" })
  expect(styled("0002-live")).toMatchObject({ weight: "bold" })
  expect(styled(" A live plan")).toMatchObject({ dimColor: true })
  expect(styled("running")).toMatchObject({ color: "suggestion" })
  expect(styled("  2/10 tasks  1m 30s · 1.5k tok")).toMatchObject({ dimColor: true })
})

test("a plan's note draws dim under its row in its state's color", () => {
  const failed: PanePlan = { ...REST_ROW, state: "failed", status: "failed", note: "the gate died" }
  const tree = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, paneWith([failed]), onPlans(NARROW))
  const drawn = drawnText(tree)
  expect(drawn.indexOf("the gate died")).toBe(drawn.indexOf("failed") + 2)
  expect(drawnElements(tree).find((row) => row.children === "the gate died")?.props).toMatchObject({
    color: "error",
    dimColor: true,
  })
})

test("every plan draws its own row past any old cap, newest first, counted by the heading", () => {
  const model = paneModelOf(descendingPlans(MANY_PLANS))
  const texts = plansTexts(
    drawnText(dashboardPaneTree(RECORDING_ELEMENTS, shownOf(model), onPlans(NARROW))),
  )
  expect(texts.slice(0, 2)).toEqual(["PLANS ", String(MANY_PLANS)])
  const slugs = texts.filter((text) => text.endsWith("-plan"))
  expect(slugs).toEqual(model.plans.rows.map((row) => row.slug))
  expect(slugs[0]).toBe(`00${MANY_PLANS}-plan`)
  expect(slugs.at(-1)).toBe("0001-plan")
})

test("a total with no rows yet draws the dim loading line, and an empty checkout its no-plans text", () => {
  const head = shownOf(paneHead(paneModelOf([planFixture()])))
  const tree = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, head, onPlans(NARROW))
  expect(plansTexts(drawnText(tree))).toEqual(["PLANS ", "1", PLANS_LOADING_TEXT])
  expect(
    drawnElements(tree).find((element) => element.children === PLANS_LOADING_TEXT)?.props,
  ).toMatchObject({ dimColor: true })
  const empty = shownOf(paneModelOf([]))
  expect(
    plansTexts(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, empty, onPlans(NARROW)))),
  ).toEqual(["PLANS ", "0", "No Makina plans in this checkout yet."])
})

test("the plan table is the Plans tab's alone: the Now tab never draws a plan row, and the tab's label counts the plans", () => {
  const shown = shownOf(paneModelOf(descendingPlans(2)))
  const now = drawnText(dashboardPaneTree(RECORDING_ELEMENTS, shown, { frame: 0, columns: NARROW }))
  expect(now).toContain(" Plans 2 ")
  expect(now.some((text) => text.endsWith("-plan"))).toBe(false)
  const plans = drawnText(dashboardPaneTree(RECORDING_ELEMENTS, shown, onPlans(NARROW)))
  expect(plans.filter((text) => text.endsWith("-plan"))).toHaveLength(2)
  expect(plans).not.toContain("Nothing is running.")
})

test("an invalid plan row slug is not rendered as a clickable open-plan button", () => {
  const invalid: PanePlan = { ...REST_ROW, slug: "invalid planning record: broken.json" }
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, paneWith([invalid]), {
    ...onPlans(WIDE),
    openPlan: () => undefined,
  })
  const hasButton = JSON.stringify(tree).includes(`plan-name-${invalid.slug}`)
  expect(hasButton).toBe(false)
})
