import { expect, test } from "bun:test"
import {
  progressBar,
  progressText,
  SPINNER,
  spinnerFrame,
  TASK_GROUPS,
  tallyTotal,
  tasksWith,
  truncate,
} from "../src/claude/paneDraw.ts"
import { PANE_TASK_STATUSES, type PaneTally, type PaneTaskStatus } from "../src/claude/paneModel.ts"

/** A tally with every status at zero but the ones given as status and count pairs. */
function tally(counts: readonly (readonly [PaneTaskStatus, number])[] = []): PaneTally {
  return {
    ...Object.fromEntries(PANE_TASK_STATUSES.map((status) => [status, 0])),
    ...Object.fromEntries(counts),
  } as PaneTally
}

/** The task counts the bar tests split a ten-cell bar by: half done, a fifth running, the rest to do. */
const DONE_COUNT = 5
const RUNNING_COUNT = 2
const TODO_COUNT = 3
/** A backlog large enough that one failure's exact share of the bar rounds to no cell. */
const BACKLOG_COUNT = 99

/** The counts of the tally-total test, and their sum. */
const SPREAD_COUNTS = [
  ["done", 1],
  ["failed", RUNNING_COUNT],
  ["unknown", TODO_COUNT],
] as const
const SPREAD_TOTAL = 6

/** The bar widths the arithmetic tests lay out. */
const BAR_WIDTH = 10
const NARROW_BAR = 3

test("the spinner cycles through its frames for any refresh count, negative included", () => {
  expect(spinnerFrame(0)).toBe(SPINNER[0])
  expect(spinnerFrame(1)).toBe(SPINNER[1])
  expect(spinnerFrame(SPINNER.length)).toBe(SPINNER[0])
  expect([spinnerFrame(-1)]).toEqual(SPINNER.slice(-1))
})

test("truncate keeps text that fits, ends a cut with an ellipsis, and never splits a surrogate pair", () => {
  expect(truncate("widget", BAR_WIDTH)).toBe("widget")
  expect(truncate("a long widget title", BAR_WIDTH)).toBe("a long wi…")
  expect(truncate("anything", 0)).toBe("")
  expect(truncate("anything", -1)).toBe("")
  expect(truncate("ab", 1)).toBe("…")
  expect(truncate("a😀bc", NARROW_BAR)).toBe("a…")
})

test("each task status falls in exactly one listed group", () => {
  for (const status of PANE_TASK_STATUSES) {
    expect(TASK_GROUPS.filter((group) => group.statuses.includes(status))).toHaveLength(1)
  }
  const rows = [
    { status: "done", id: "T1", title: "a" },
    { status: "in_progress", id: "T2", title: "b" },
    { status: "failed", id: "T3", title: "c" },
  ] as const
  expect(tasksWith(rows, ["done", "failed"]).map((task) => task.id)).toEqual(["T1", "T3"])
})

test("the counter and percentage count done tasks of all, and read as a dash with none", () => {
  expect(progressText(tally())).toEqual({ counter: "0/0", percent: "–" })
  expect(
    progressText(
      tally([
        ["done", 1],
        ["todo", 2],
      ]),
    ),
  ).toEqual({ counter: "1/3", percent: "33%" })
  expect(tallyTotal(tally(SPREAD_COUNTS))).toBe(SPREAD_TOTAL)
})

test("the bar is all empty with no tasks, and at least one cell however narrow", () => {
  expect(progressBar(tally(), BAR_WIDTH)).toEqual([
    { cells: BAR_WIDTH, color: "subtle", empty: true },
  ])
  expect(progressBar(tally([["todo", 1]]), 0)).toEqual([{ cells: 1, color: "subtle", empty: true }])
})

test("the bar's runs span each status's share of the width and always sum to it", () => {
  const segments = progressBar(
    tally([
      ["done", DONE_COUNT],
      ["in_progress", RUNNING_COUNT],
      ["todo", TODO_COUNT],
    ]),
    BAR_WIDTH,
  )
  expect(segments).toEqual([
    { cells: DONE_COUNT, color: "success", empty: false },
    { cells: RUNNING_COUNT, color: "suggestion", empty: false },
    { cells: TODO_COUNT, color: "subtle", empty: true },
  ])
  const all = progressBar(
    tally([
      ["done", 1],
      ["failed", 1],
      ["in_review", 1],
    ]),
    BAR_WIDTH,
  )
  expect(all.reduce((sum, segment) => sum + segment.cells, 0)).toBe(BAR_WIDTH)
  expect(all.every((segment) => !segment.empty)).toBe(true)
})

test("a status with tasks keeps a cell while an empty cell is left, so it never vanishes from the bar", () => {
  const segments = progressBar(
    tally([
      ["failed", 1],
      ["todo", BACKLOG_COUNT],
    ]),
    BAR_WIDTH,
  )
  expect(segments[0]).toEqual({ cells: 1, color: "error", empty: false })
  expect(segments.reduce((sum, segment) => sum + segment.cells, 0)).toBe(BAR_WIDTH)
})
