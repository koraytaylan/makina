import { expect, test } from "bun:test"
import {
  RUN_TASK_GROUPS,
  RUN_TASK_SPINNER,
  RUN_TASK_STATUSES,
  RUN_TASK_TALLY_ORDER,
  type RunTaskStatus,
  type RunTaskTally,
  runTaskProgressText,
  runTaskSpinnerFrame,
  runTaskTallyCount,
  runTaskTallyTotal,
} from "@makina/core/runTaskView.ts"
import { detailOf, progressBar, stageColor, truncate } from "../src/paneDraw.ts"

/** A tally with every status at zero but the ones given as status and count pairs. */
function tally(counts: readonly (readonly [RunTaskStatus, number])[] = []): RunTaskTally {
  return {
    ...Object.fromEntries(RUN_TASK_STATUSES.map((status) => [status, 0])),
    ...Object.fromEntries(counts),
  } as RunTaskTally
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

/** Two tasks running and one in review. */
const RUNNING_WITH_REVIEW = 3

test("the spinner cycles through its frames for any refresh count, negative included", () => {
  expect(runTaskSpinnerFrame(0)).toBe(RUN_TASK_SPINNER[0])
  expect(runTaskSpinnerFrame(1)).toBe(RUN_TASK_SPINNER[1])
  expect(runTaskSpinnerFrame(RUN_TASK_SPINNER.length)).toBe(RUN_TASK_SPINNER[0])
  expect([runTaskSpinnerFrame(-1)]).toEqual(RUN_TASK_SPINNER.slice(-1))
})

test("truncate keeps text that fits, ends a cut with an ellipsis, and never splits a surrogate pair", () => {
  expect(truncate("widget", BAR_WIDTH)).toBe("widget")
  expect(truncate("a long widget title", BAR_WIDTH)).toBe("a long wi…")
  expect(truncate("anything", 0)).toBe("")
  expect(truncate("anything", -1)).toBe("")
  const cjkCells = 5
  expect(truncate("ab", 1)).toBe("…")
  expect(truncate("a😀bc", NARROW_BAR)).toBe("a…")
  expect(truncate("漢字カタカナ", cjkCells)).toBe("漢字…")
})

test("detailOf joins the parts a row has and leaves out the missing ones", () => {
  expect(detailOf(["a", undefined, "b"])).toBe("a · b")
  expect(detailOf([undefined])).toBe("")
})

test("each task status falls in exactly one listed group", () => {
  for (const status of RUN_TASK_STATUSES) {
    expect(RUN_TASK_GROUPS.filter((group) => group.statuses.includes(status))).toHaveLength(1)
  }
})

test("the counter and percentage count done tasks of all, and read as a dash with none", () => {
  expect(runTaskProgressText(tally())).toEqual({ counter: "0/0", percent: "–" })
  expect(
    runTaskProgressText(
      tally([
        ["done", 1],
        ["todo", 2],
      ]),
    ),
  ).toEqual({ counter: "1/3", percent: "33%" })
  expect(runTaskTallyTotal(tally(SPREAD_COUNTS))).toBe(SPREAD_TOTAL)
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
    { cells: RUNNING_COUNT + TODO_COUNT, color: "subtle", empty: true },
  ])
  const all = progressBar(
    tally([
      ["done", 1],
      ["failed", 1],
      ["stopped", 1],
    ]),
    BAR_WIDTH,
  )
  expect(all.reduce((sum, segment) => sum + segment.cells, 0)).toBe(BAR_WIDTH)
  expect(all.every((segment) => !segment.empty)).toBe(true)
})

test("work under way leaves the bar empty, as the band's count does, and the tally counts review as running", () => {
  const working = tally([
    ["in_progress", 2],
    ["in_review", 1],
  ])
  expect(progressBar(working, BAR_WIDTH)).toEqual([
    { cells: BAR_WIDTH, color: "subtle", empty: true },
  ])
  expect(runTaskTallyCount(working, "in_progress")).toBe(RUNNING_WITH_REVIEW)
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

/** A run one task short of finished on a twenty-cell bar, whose share rounds to a whole bar. */
const NEARLY_ALL_OF_FORTY = 39
const WIDE_BAR = 20

test("the bar keeps its last cell empty while a task is unfinished, and fills it once every task is", () => {
  const segments = progressBar(
    tally([
      ["done", NEARLY_ALL_OF_FORTY],
      ["in_review", 1],
    ]),
    WIDE_BAR,
  )
  expect(segments).toEqual([
    { cells: WIDE_BAR - 1, color: "success", empty: false },
    { cells: 1, color: "subtle", empty: true },
  ])
  expect(
    progressBar(
      tally([
        ["done", NEARLY_ALL_OF_FORTY],
        ["failed", 1],
      ]),
      WIDE_BAR,
    ).some((segment) => segment.empty),
  ).toBe(false)
})

test("each stage has the card color the table gives it, and an unknown stage draws in plain text color", () => {
  const colors = [
    ["queued", "subtle"],
    ["setup", "subtle"],
    ["develop", "suggestion"],
    ["architect", "claude"],
    ["amend", "remember"],
    ["gates", "planMode"],
    ["review", "autoAccept"],
    ["land", "warning"],
    ["teardown", "success"],
    ["mystery", "text"],
  ] as const
  for (const [stage, color] of colors) {
    expect(stageColor(stage)).toBe(color)
  }
})

test("a stopped status is a warning counted with the bar's finished statuses, and each finished status keeps its own color", () => {
  expect(RUN_TASK_TALLY_ORDER).toContain("stopped")
  const colorOf = (status: RunTaskStatus) => progressBar(tally([[status, 1]]), BAR_WIDTH)[0]?.color
  expect(colorOf("stopped")).toBe("warning")
  expect(colorOf("done")).toBe("success")
  expect(colorOf("failed")).toBe("error")
})
