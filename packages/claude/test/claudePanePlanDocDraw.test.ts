/**
 * A plan's detail tab as the pane draws it: its label in the strip, its header, its documents' lines
 * by kind, its three empty states, the surface without buttons, and the press on a plan row's name.
 */

import { expect, test } from "bun:test"
import { dashboardPaneTree, type PaneShown, type PaneView } from "../src/dashboardPaneView.tsx"
import { paneTabKey, paneTaskKey } from "../src/modPaneLog.ts"
import { detailPlanOf, planTabLabel } from "../src/paneDetailPlan.ts"
import { PANE_PLANS_TAB, type PaneDetail } from "../src/paneDetailView.tsx"
import type { PanePlanDocLine } from "../src/panePlanDocModel.ts"
import { MISSING_PLAN_TEXT, READING_PLAN_TEXT } from "../src/panePlanDocView.tsx"
import { paneModelOf, planFixture, shownOf } from "./claudeDashboardPaneFixtures.ts"
import {
  drawnElements,
  drawnForm,
  drawnText,
  RECORDING_ELEMENTS,
  RECORDING_PRESSABLE_ELEMENTS,
  RECORDING_STYLED_ELEMENTS,
} from "./claudeModUiHarness.ts"

const PLAN = "0007-read-widget"

const WIDE = 100
const NARROW = 30

const KEY = paneTabKey({ plan: PLAN })

const LINES: readonly PanePlanDocLine[] = [
  { kind: "file", text: "PLAN.md" },
  { kind: "text", text: "# Read widget" },
  { kind: "text", text: "" },
  { kind: "text", text: "It builds the widget." },
  { kind: "file", text: "tasks/0101-build.md" },
  { kind: "note", text: "(empty)" },
]

/** The pane over one plan, whose row names its title and status. */
function shownWithPlan(): PaneShown {
  return shownOf(
    paneModelOf([
      planFixture({ slug: PLAN, title: "Read the widget", status: "Pending approval" }),
    ]),
  )
}

/** The pane over no plan row at all. */
function shownWithoutPlan(): PaneShown {
  return shownOf(paneModelOf([]))
}

/** The detail state of the open plan tab over `shown`, with `docs`. */
function planDetail(shown: PaneShown, docs: PaneDetail["docs"]): PaneDetail {
  return {
    tabs: [{ key: KEY, label: planTabLabel(PLAN), closable: true }],
    active: KEY,
    plan: detailPlanOf(shown.plans, PLAN),
    docs,
    onSelect: () => undefined,
    onClose: () => undefined,
  }
}

/** The view of a body `columns` wide with `detail` open. */
function viewOf(columns: number, detail: PaneDetail): PaneView {
  return { frame: 0, columns, detail }
}

test("a plan's tab is labelled by its number, and a slug with none by the slug cut, never as a task's tab is", () => {
  expect(planTabLabel(PLAN)).toBe("plan 0007")
  expect(planTabLabel("read-the-widget-with-a-very-long-slug")).toBe("plan read-the-wi…")
  expect(planTabLabel("widget")).toBe("plan widget")
  expect(paneTabKey({ plan: PLAN })).not.toBe(paneTaskKey({ plan: PLAN, task: "0007" }))
})

test("the strip draws the plan's label with a close button that closes its tab", () => {
  const closed: string[] = []
  const shown = shownWithPlan()
  const detail = {
    ...planDetail(shown, { lines: LINES }),
    onClose: (key: string) => closed.push(key),
  }
  const tree = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shown, viewOf(WIDE, detail))
  expect(drawnText(drawnForm(tree, `tab-${KEY}`).children)).toEqual([" plan 0007 "])
  const close = drawnForm(tree, `close-${KEY}`).onPress as () => void
  close()
  expect(closed).toEqual([KEY])
})

test("the header names the plan's title with its state's mark, then its slug, status and progress", () => {
  const shown = shownWithPlan()
  const [row] = shown.plans.rows
  const tree = dashboardPaneTree(
    RECORDING_STYLED_ELEMENTS,
    shown,
    viewOf(WIDE, planDetail(shown, { lines: LINES })),
  )
  const drawn = drawnText(tree)
  expect(drawn).toContain("Read the widget")
  expect(drawn).toContain(`${PLAN} · Pending approval · ${row?.progress}`)
  const title = drawnElements(tree).find((element) => element.children === "Read the widget")
  expect(title?.props).toMatchObject({ weight: "bold" })
})

test("a plan the held rows do not name has its slug alone for a header", () => {
  const shown = shownWithoutPlan()
  const drawn = drawnText(
    dashboardPaneTree(RECORDING_ELEMENTS, shown, viewOf(WIDE, planDetail(shown, { lines: LINES }))),
  )
  expect(drawn).toContain(PLAN)
  expect(drawn).not.toContain("Read the widget")
})

test("a document's path is bold in the accent colour after an empty line, a heading is bold, a note is dim and a blank line keeps its row", () => {
  const shown = shownWithPlan()
  const tree = dashboardPaneTree(
    RECORDING_STYLED_ELEMENTS,
    shown,
    viewOf(WIDE, planDetail(shown, { lines: LINES })),
  )
  const elements = drawnElements(tree)
  const text = (value: string) => elements.find((element) => element.children === value)
  expect(text("PLAN.md")?.props).toMatchObject({ weight: "bold", color: "claude" })
  expect(text("tasks/0101-build.md")?.props).toMatchObject({ weight: "bold", color: "claude" })
  const boxes = elements.filter(
    (element) =>
      element.type === "Box" &&
      drawnElements(element.children).some(
        (inner) => inner.children === "PLAN.md" || inner.children === "tasks/0101-build.md",
      ),
  )
  const margins = boxes.filter((box) => "marginTop" in box.props).map((box) => box.props.marginTop)
  expect(margins).toContain(0)
  expect(margins).toContain(1)
  expect(text("# Read widget")?.props).toMatchObject({ weight: "bold" })
  expect(text("It builds the widget.")?.props.weight).toBeUndefined()
  expect(text("(empty)")?.props).toMatchObject({ dimColor: true })
  expect(drawnText(tree)).toContain(" ")
})

test("the lines draw in order at a wide and at a narrow width", () => {
  const shown = shownWithPlan()
  for (const columns of [WIDE, NARROW]) {
    const drawn = drawnText(
      dashboardPaneTree(
        RECORDING_ELEMENTS,
        shown,
        viewOf(columns, planDetail(shown, { lines: LINES })),
      ),
    )
    const wanted = LINES.map((line) => {
      if (line.text === "") {
        return " "
      }
      return line.text
    })
    const at = drawn.indexOf(wanted[0] ?? "")
    expect(drawn.slice(at, at + wanted.length)).toEqual(wanted)
    expect(drawn).toContain("Read the widget")
  }
})

test("a plan's tab says it is being read, why it could not be read, and that the plan is no longer listed", () => {
  const shown = shownWithPlan()
  for (const columns of [WIDE, NARROW]) {
    const draw = (docs: PaneDetail["docs"]) =>
      drawnText(
        dashboardPaneTree(RECORDING_ELEMENTS, shown, viewOf(columns, planDetail(shown, docs))),
      )
    expect(draw(undefined)).toContain(READING_PLAN_TEXT)
    expect(draw({ error: "the engine refused" })).toContain("the engine refused")
    expect(draw({ lines: [] })).toContain(MISSING_PLAN_TEXT)
    expect(draw({ lines: LINES })).not.toContain(MISSING_PLAN_TEXT)
  }
  const dim = (text: string) =>
    drawnElements(
      dashboardPaneTree(
        RECORDING_STYLED_ELEMENTS,
        shown,
        viewOf(WIDE, planDetail(shown, undefined)),
      ),
    ).find((element) => element.children === text)?.props
  expect(dim(READING_PLAN_TEXT)).toMatchObject({ dimColor: true })
})

test("a surface that draws no buttons still shows the tab's label and every line", () => {
  const shown = shownWithPlan()
  const drawn = drawnText(
    dashboardPaneTree(RECORDING_ELEMENTS, shown, viewOf(WIDE, planDetail(shown, { lines: LINES }))),
  )
  expect(drawn).toContain(" plan 0007 ")
  expect(drawn).toContain("It builds the widget.")
  expect(drawn).toContain("tasks/0101-build.md")
})

test("a press on a plan row's name opens the plan, where the surface draws buttons and the view handles it", () => {
  const shown = shownWithPlan()
  const opened: string[] = []
  const view = {
    frame: 0,
    columns: WIDE,
    openPlan: (slug: string) => opened.push(slug),
    detail: {
      tabs: [],
      active: PANE_PLANS_TAB,
      onSelect: () => undefined,
      onClose: () => undefined,
    },
  }
  const pressed = drawnForm(
    dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shown, view),
    `plan-name-${PLAN}`,
  )
  ;(pressed.onPress as () => void)()
  expect(opened).toEqual([PLAN])
  const plain = dashboardPaneTree(RECORDING_ELEMENTS, shown, view)
  expect(drawnText(plain)).toContain(PLAN)
  const unhandled = dashboardPaneTree(RECORDING_PRESSABLE_ELEMENTS, shown, {
    ...view,
    openPlan: undefined,
  })
  expect(() => drawnForm(unhandled, `plan-name-${PLAN}`)).toThrow()
})
