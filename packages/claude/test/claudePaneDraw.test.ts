import { expect, test } from "bun:test"
import {
  RUN_TASK_GROUPS,
  RUN_TASK_SPINNER,
  RUN_TASK_TALLY_ORDER,
  RUN_TASK_TRACK_PENDING_CELL,
  RUN_TASK_TRACK_REACHED_CELL,
  runTaskProgressText,
  runTaskSpinnerFrame,
  runTaskTallyCount,
  runTaskTallyTotal,
} from "@makina/core/runTaskView.ts"
import {
  detailOf,
  progressBar,
  RUN_STATE_STYLES,
  SUBTLE_COLOR,
  stageColor,
  stageTrack,
  TASK_STYLES,
  tasksWith,
  truncate,
} from "../src/paneDraw.ts"
import { PANE_TASK_STATUSES, type PaneTally, type PaneTaskStatus } from "../src/paneModel.ts"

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

/** How many cells a card's track has. */
const TRACK_CELLS = 6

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
  expect(truncate("ab", 1)).toBe("…")
  expect(truncate("a😀bc", NARROW_BAR)).toBe("a…")
})

test("detailOf joins the parts a row has and leaves out the missing ones", () => {
  expect(detailOf(["a", undefined, "b"])).toBe("a · b")
  expect(detailOf([undefined])).toBe("")
})

test("each task status falls in exactly one listed group", () => {
  for (const status of PANE_TASK_STATUSES) {
    expect(RUN_TASK_GROUPS.filter((group) => group.statuses.includes(status))).toHaveLength(1)
  }
  const rows = [
    { status: "done", id: "T1", title: "a" },
    { status: "in_progress", id: "T2", title: "b" },
    { status: "failed", id: "T3", title: "c" },
  ] as const
  expect(tasksWith(rows, ["done", "failed"]).map((task) => task.id)).toEqual(["T1", "T3"])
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

test("a task status's stopped style is a warning pause, counted with the bar's finished statuses", () => {
  expect(TASK_STYLES.stopped).toEqual({ icon: "⏸", color: "warning", label: "stopped" })
  expect(RUN_TASK_TALLY_ORDER).toContain("stopped")
  const [segment] = progressBar(tally([["stopped", 1]]), BAR_WIDTH)
  expect(segment).toEqual({ cells: BAR_WIDTH, color: "warning", empty: false })
})

test("each task status carries the shared mark and label, in its own theme color", () => {
  expect(TASK_STYLES.in_progress).toEqual({
    icon: "●",
    color: "suggestion",
    label: "running",
  })
  expect(TASK_STYLES.in_review).toEqual({ icon: "◆", color: "autoAccept", label: "in review" })
  expect(TASK_STYLES.todo).toEqual({ icon: "○", color: SUBTLE_COLOR, label: "to do" })
})

test("the header names each run state, with a spinner for the running one", () => {
  expect(RUN_STATE_STYLES.idle).toEqual({ mark: "○", label: "idle", color: "subtle" })
  expect(RUN_STATE_STYLES.running.mark).toBeUndefined()
  expect(RUN_STATE_STYLES.stopping).toEqual({ mark: "◼", label: "stopping", color: "warning" })
})

test("a track has six cells: done ones green, the current one in its stage's color and the rest faint", () => {
  const cellsAt = [
    [["setup", "subtle"]],
    [
      ["develop", "suggestion"],
      ["architect", "claude"],
      ["amend", "remember"],
    ],
    [["gates", "planMode"]],
    [["review", "autoAccept"]],
    [["land", "warning"]],
    [["teardown", "success"]],
  ].flatMap((stages, done) => stages.map(([stage, color]) => ({ stage, done, color })))
  for (const { stage, done, color } of cellsAt) {
    const track = stageTrack(stage)
    expect(track).toHaveLength(TRACK_CELLS)
    expect(track.slice(0, done)).toEqual(
      Array.from({ length: done }, () => ({
        text: RUN_TASK_TRACK_REACHED_CELL,
        color: "success",
        dim: false,
      })),
    )
    expect(track[done]).toEqual({ text: RUN_TASK_TRACK_REACHED_CELL, color, dim: false })
    expect(track.slice(done + 1)).toEqual(
      Array.from({ length: TRACK_CELLS - done - 1 }, () => ({
        text: RUN_TASK_TRACK_PENDING_CELL,
        color: "subtle",
        dim: true,
      })),
    )
  }
})

test("a queued or unknown stage reaches no cell of the track", () => {
  for (const stage of ["queued", "mystery"]) {
    expect(stageTrack(stage).every((cell) => cell.dim)).toBe(true)
  }
})
