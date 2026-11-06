import { expect, test } from "bun:test"
import { dashboardPaneModel } from "../src/claude/dashboardPane.ts"
import { dashboardPaneTree, FOOTER_TEXT } from "../src/claude/dashboardPaneView.tsx"
import { SPINNER } from "../src/claude/paneDraw.ts"
import { MAX_PANE_ROWS, type PaneModel, type PaneTask } from "../src/claude/paneModel.ts"
import { SUMMARY_ARGUMENT_HINT, SUMMARY_COMMAND_NAME } from "../src/commandText.ts"
import { dashboardTask, numberedPlan, planFixture } from "./claudeDashboardPaneFixtures.ts"
import {
  drawnElements,
  drawnText,
  RECORDING_ELEMENTS,
  RECORDING_STYLED_ELEMENTS,
} from "./claudeModUiHarness.ts"

/** The pane width the draw tests lay out for, and the narrow one the cut test uses. */
const COLUMNS = 40
const NARROW_COLUMNS = 10
/** The refresh tick count the spinner test draws at. */
const FRAME = 3

/** The header lines of an idle pane, before its summary line. */
const IDLE_HEADER = ["⬢ Makina", "○ idle"]

/** The drawn plan row of the numbered plan, with the status and progress the draw tests give it. */
function numberedPlanRow(index: number): string {
  return `· 000${index}-plan (Plan ${index}): Pending; run running; progress 0/1 tasks`
}

test("a pane whose model has not loaded yet draws the loading line", () => {
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, undefined))).toEqual([
    "Loading the Makina dashboard...",
  ])
})

test("a pane whose model could not be read draws that line alone", () => {
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, "unreadable"))).toEqual(["unreadable"])
})

test("an empty checkout draws the idle header, the no-plans text under PLANS and the footer naming the stop command", () => {
  const model = dashboardPaneModel([])
  expect(drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model))).toEqual([
    ...IDLE_HEADER,
    "idle; no run is live; 0 plans.",
    "PLANS ",
    "0",
    "No Makina plans in this checkout yet.",
    FOOTER_TEXT,
  ])
  expect(FOOTER_TEXT).toBe("/makina-stop stops every run")
})

/** The progress bar, counter and tally a 40-column pane draws for one done, one running and one waiting task. */
const LIVE_BAR_AND_TALLY = [
  "██████████",
  "░░░░░░░░░░░░░░░░░░░░░",
  " 1/3",
  " 33%",
  "✓ 1 ",
  "done",
  "● 1 ",
  "running",
  "○ 1 ",
  "to do",
]

/** The WAITING and DONE groups, the plan section, the event section and the footer of the same pane. */
const LIVE_REST = [
  "WAITING ",
  "1",
  "○ T2 Next",
  "DONE ",
  "1",
  "✓ ",
  "T1",
  " Done",
  "",
  "RECENT ",
  "1",
  "· T3 started",
  FOOTER_TEXT,
]

test("a live run draws the spinner of the tick, its run row, the bar and tally, and its tasks in RUNNING, WAITING and DONE", () => {
  const model = dashboardPaneModel(
    [
      planFixture({
        execution: "running",
        tasks: [
          dashboardTask({ id: "T1", title: "Done", status: "done" }),
          dashboardTask({ id: "T2", title: "Next", status: "todo" }),
          dashboardTask({ id: "T3", title: "Now", status: "in_progress", stage: "develop" }),
        ],
      }),
    ],
    { events: ["T3 started"] },
  )
  const spin = SPINNER[FRAME]
  expect(
    drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model, { frame: FRAME, columns: COLUMNS })),
  ).toEqual([
    "⬢ Makina",
    `${spin} running`,
    "1 run live; 1 plan.",
    "· 0001-add-widget; run running; progress 0/1 tasks",
    ...LIVE_BAR_AND_TALLY,
    "RUNNING ",
    "1",
    `${spin} `,
    "T3",
    " Now",
    "develop",
    "",
    "",
    "━━ ",
    "━━ ",
    "── ",
    "── ",
    "── ",
    "── ",
    "",
    ...LIVE_REST,
  ])
})

test("planning rows draw under PLANNING while the planning spins the header", () => {
  const model = dashboardPaneModel([], { planning: { phase: "discovering" } })
  const drawn = drawnText(dashboardPaneTree(RECORDING_ELEMENTS, model))
  expect(drawn.slice(0, 2)).toEqual(["⬢ Makina", `${SPINNER[0]} running`])
  expect(drawn).toContain("PLANNING ")
  expect(drawn).toContain("· Planning: discovering how to split the work")
})

test("a narrow pane cuts a task's title to the room its id and details leave", () => {
  const title = "a task title far longer than the narrow pane"
  const model = dashboardPaneModel([
    planFixture({
      execution: "running",
      tasks: [dashboardTask({ id: "T1", title, stage: "review" })],
    }),
  ])
  const drawn = drawnText(
    dashboardPaneTree(RECORDING_ELEMENTS, model, { frame: 0, columns: NARROW_COLUMNS }),
  )
  const cut = drawn.find((line) => line.startsWith("○ T1 a task"))
  expect(cut?.endsWith("…")).toBe(true)
  expect(cut?.length).toBeLessThan(title.length)
})

test("rows past the cap draw the overflow line under the plans and after the run rows", () => {
  const plans = Array.from({ length: MAX_PANE_ROWS + 1 }, (_, index) => numberedPlan(index + 1))
  const live = plans.map((plan) => ({ ...plan, execution: "running" as const }))
  const drawn = drawnText(
    dashboardPaneTree(RECORDING_ELEMENTS, dashboardPaneModel([...plans, ...live])),
  )
  const pointer = `/${SUMMARY_COMMAND_NAME} ${SUMMARY_ARGUMENT_HINT} lists them as text.`
  const plansAt = drawn.indexOf("PLANS ")
  expect(drawn.slice(plansAt + 2, plansAt + 2 + MAX_PANE_ROWS)).toEqual(
    Array.from({ length: MAX_PANE_ROWS }, (_, index) =>
      numberedPlanRow(index + 1).replace("run running", "run not started"),
    ),
  )
  expect(drawn[plansAt + 2 + MAX_PANE_ROWS]).toBe(`1 plan not shown; ${pointer}`)
  expect(drawn).toContain(`1 run not shown; ${pointer}`)
})

/** The fields of a running card the card tests draw. */
const REVIEW_CARD: PaneTask = {
  status: "in_review",
  id: "prove-the-stall",
  title: "Hold the stall inside the turn",
  stage: "review",
  elapsed: "30m 00s",
  stageElapsed: "4m 00s",
  tokens: "1.2M tok",
  note: "round 2",
  model: "sonnet#medium",
}

/** The pane of a live run whose only task rows are `rows`. */
function paneOf(rows: readonly PaneTask[], state: PaneModel["state"] = "running"): PaneModel {
  const model = dashboardPaneModel([planFixture({ execution: "running" })])
  return { ...model, state, tasks: { rows: [...rows] } }
}

test("a running card has the reference's anatomy: a dim round border in its stage's color and its three lines", () => {
  const tree = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, paneOf([REVIEW_CARD]), {
    frame: FRAME,
    columns: COLUMNS,
  })
  const elements = drawnElements(tree)
  const [card] = elements.filter((element) => element.props.borderStyle !== undefined)
  expect(card.type).toBe("Box")
  expect(card.props).toMatchObject({
    flexDirection: "column",
    marginTop: 1,
    paddingLeft: 1,
    borderStyle: "round",
    borderColor: "autoAccept",
    borderDimColor: true,
  })
  const drawn = drawnText(card)
  expect(drawn).toEqual([
    `${SPINNER[FRAME]} `,
    "prove-the-stall",
    " Hold the stall…",
    "review",
    " · round 2 · sonnet#medium",
    "4m 00s",
    "━━ ",
    "━━ ",
    "━━ ",
    "━━ ",
    "── ",
    "── ",
    "Σ 30m 00s · 1.2M tok",
  ])
  const cells = drawnElements(card).filter(
    (element) => element.type === "Text" && String(element.children).length === "━━ ".length,
  )
  expect(cells.map((cell) => [cell.props.color, cell.props.dimColor])).toEqual([
    ["success", false],
    ["success", false],
    ["success", false],
    ["autoAccept", false],
    ["subtle", true],
    ["subtle", true],
  ])
})

test("a card's id is bold and its stage bold in the stage's color, with its detail and clocks dim", () => {
  const tree = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, paneOf([REVIEW_CARD]))
  const styled = (text: string) =>
    drawnElements(tree).find((element) => element.children === text)?.props
  expect(styled("prove-the-stall")).toMatchObject({ weight: "bold" })
  expect(styled("review")).toMatchObject({ weight: "bold", color: "autoAccept" })
  expect(styled(" · round 2 · sonnet#medium")).toMatchObject({ dimColor: true })
  expect(styled("4m 00s")).toMatchObject({ dimColor: true })
  expect(styled("Σ 30m 00s · 1.2M tok")).toMatchObject({ dimColor: true })
})

test("a card with no note, model or totals leaves its detail and total empty", () => {
  const bare: PaneTask = { status: "in_progress", id: "T1", title: "Build", stage: "setup" }
  const drawn = drawnText(dashboardPaneTree(RECORDING_ELEMENTS, paneOf([bare])))
  expect(drawn.slice(drawn.indexOf("T1"), drawn.indexOf("━━ "))).toEqual([
    "T1",
    " Build",
    "setup",
    "",
    "",
  ])
  expect(drawn).not.toContain("Σ ")
})

test("waiting rows are dim, a finished task shows its time at right, and a failed or stopped one its note under it", () => {
  const rows: PaneTask[] = [
    { status: "todo", id: "T1", title: "Next", stage: "queued" },
    {
      status: "failed",
      id: "T2",
      title: "Broke",
      elapsed: "1m 05s",
      tokens: "2k tok",
      note: "setup: worktree: no disk",
    },
    { status: "stopped", id: "T3", title: "Halted", note: "stopped at develop" },
    { status: "done", id: "T4", title: "Landed", stage: "done", elapsed: "3m 12s" },
  ]
  const tree = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, paneOf(rows), {
    frame: 0,
    columns: COLUMNS,
  })
  const styled = (text: string) =>
    drawnElements(tree).find((element) => element.children === text)?.props
  expect(styled("○ T1 Next")).toMatchObject({ dimColor: true })
  expect(styled("✗ ")).toMatchObject({ color: "error" })
  expect(styled("⏸ ")).toMatchObject({ color: "warning" })
  expect(styled("setup: worktree: no disk")).toMatchObject({ color: "error", dimColor: true })
  expect(styled("stopped at develop")).toMatchObject({ color: "warning" })
  const drawn = drawnText(tree)
  expect(drawn).toContain("1m 05s · 2k tok")
  expect(drawn).toContain("3m 12s")
  expect(drawn).not.toContain("done")
})

test("the header names the stopping and error states in their colors", () => {
  const stopping = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, paneOf([], "stopping"))
  expect(drawnText(stopping).slice(0, 2)).toEqual(["⬢ Makina", "◼ stopping"])
  expect(drawnElements(stopping).find((row) => row.children === "◼ stopping")?.props.color).toBe(
    "warning",
  )
  const failed = dashboardPaneTree(RECORDING_STYLED_ELEMENTS, paneOf([], "error"))
  expect(drawnElements(failed).find((row) => row.children === "✗ error")?.props.color).toBe("error")
})
