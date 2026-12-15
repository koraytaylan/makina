/** The dashboard pane's states and their colors: loading, unreadable, the header's state word, the tabs and the cards' own colors. */
import { expect, test } from "bun:test"
import { RUN_TASK_SPINNER as SPINNER } from "@makina/core/runTaskView.ts"
import { dashboardPaneTree, type PaneShown } from "../src/dashboardPaneView.tsx"
import { stageColor } from "../src/paneDraw.ts"
import { shownOver } from "./claudeDashboardPaneFixtures.ts"
import { drawnElements, drawnText, RECORDING_STYLED_ELEMENTS } from "./claudeModUiHarness.ts"
import { paneNowOf } from "./claudePaneNowLayout.ts"
import {
  approvalView,
  failedView,
  gatesView,
  implementingView,
  readingView,
  watchingView,
} from "./claudePaneNowScenes.ts"

/** The pane width the tests draw at, and the tick the spinner test draws at. */
const COLUMNS = 60
const FRAME = 3

/** The shown pane over a scene's view. */
function shownOf(view: ReturnType<typeof implementingView>): PaneShown {
  return shownOver(paneNowOf(view))
}

/** The props of the first drawn element that carries `text`. */
function propsOf(tree: unknown, text: string) {
  return drawnElements(tree).find((element) => element.children === text)?.props
}

test("a pane whose model has not loaded yet draws the loading line, and one that could not be read draws that line alone", () => {
  expect(drawnText(dashboardPaneTree(RECORDING_STYLED_ELEMENTS, undefined))).toEqual([
    "Loading the Makina dashboard...",
  ])
  expect(drawnText(dashboardPaneTree(RECORDING_STYLED_ELEMENTS, "unreadable"))).toEqual([
    "unreadable",
  ])
})

test("the header draws the product name in the pane's color and the state word at its right in its tone", () => {
  const draw = (view: ReturnType<typeof implementingView>) =>
    dashboardPaneTree(RECORDING_STYLED_ELEMENTS, shownOf(view), { frame: 0, columns: COLUMNS })
  const watching = draw(watchingView())
  expect(propsOf(watching, "⬢ Makina")).toMatchObject({ weight: "bold", color: "claude" })
  expect(propsOf(watching, "○ watching")).toMatchObject({ weight: "bold", color: "subtle" })
  const approval = draw(approvalView())
  expect(propsOf(approval, "◎ needs you")).toMatchObject({ weight: "bold", color: "warning" })
})

test("a failed first block marks the state word with the failure's cross in the error color", () => {
  const tree = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, shownOf(failedView()), {
    frame: 0,
    columns: COLUMNS,
  })
  expect(propsOf(tree, "✗ needs you")).toMatchObject({ weight: "bold", color: "error" })
})

test("work under way spins the state word, one frame for each refresh tick", () => {
  for (const frame of [0, 1, FRAME]) {
    const tree = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, shownOf(implementingView()), {
      frame,
      columns: COLUMNS,
    })
    expect(drawnText(tree)[1]).toBe(`${SPINNER[frame % SPINNER.length]} working`)
  }
})

test("the tab strip names the tabs of the view: Now, then Plans with the plan count", () => {
  const tree = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, shownOf(readingView()), {
    frame: 0,
    columns: COLUMNS,
  })
  const text = drawnText(tree)
  expect(text).toContain(" Now ")
  expect(text.some((entry) => entry.startsWith(" Plans "))).toBe(true)
})

test("a card draws a round border in its stage's color while it works, and in its tone's color once it needs a person or failed", () => {
  const borders = (view: ReturnType<typeof implementingView>) =>
    drawnElements(
      dashboardPaneTree(RECORDING_STYLED_ELEMENTS, shownOf(view), { frame: 0, columns: COLUMNS }),
    )
      .map((element) => element.props)
      .filter((props) => props.borderStyle === "round")
      .map((props) => props.borderColor)
  const working = borders(gatesView())
  expect(working.length).toBeGreaterThan(0)
  expect(working).toContain(stageColor("gates"))
  expect(borders(failedView())).toContain("error")
})

test("idle views with no hint or plan actions omit the empty footer wrapper", () => {
  const view = { ...watchingView(), hint: "" }
  const shown = shownOver(paneNowOf(view))
  const tree = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, shown, { frame: 0, columns: COLUMNS })
  const spacers = drawnElements(tree).filter((el) => el.props.flexGrow === 1)
  expect(spacers).toHaveLength(0)
})
