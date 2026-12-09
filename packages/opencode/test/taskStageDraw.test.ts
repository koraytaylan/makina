/** The sidebar's plain-drawing arithmetic: status marks, stage tracks, tallies and the bar. */
import { expect, test } from "bun:test"
import {
  RUN_TASK_BAR_EMPTY_CELL,
  RUN_TASK_BAR_FILLED_CELL,
  RUN_TASK_TRACK_PENDING_CELL,
  RUN_TASK_TRACK_REACHED_CELL,
  runTaskFilledCells,
  runTaskProgressText,
  runTaskTally,
} from "@makina/core/runTaskView.ts"
import {
  progressBar,
  type SidebarPalette,
  sidebarTaskStatus,
  stageColor,
  stageTrack,
  taskStyles,
} from "../src/taskStageDraw.ts"

const PALETTE: SidebarPalette = {
  accent: "accent",
  muted: "muted",
  success: "success",
  error: "error",
  warning: "warning",
  info: "info",
  text: "text",
} as unknown as SidebarPalette

test("a packet's status maps to its sidebar status, gated tasks read as to do", () => {
  expect(sidebarTaskStatus({ status: "in_progress" })).toBe("in_progress")
  expect(sidebarTaskStatus({ status: "in_review" })).toBe("in_review")
  expect(sidebarTaskStatus({ status: "failed" })).toBe("failed")
  expect(sidebarTaskStatus({ status: "todo" })).toBe("todo")
  expect(sidebarTaskStatus({ status: "done" })).toBe("done")
  expect(sidebarTaskStatus({ status: "unknown" })).toBe("unknown")
  expect(sidebarTaskStatus({ status: "todo", gated: true })).toBe("todo")
})

test("each status gets the pane's mark and its theme color", () => {
  const styles = taskStyles(PALETTE)
  expect(styles.in_progress).toMatchObject({ icon: "●", color: "accent", label: "running" })
  expect(styles.in_review).toMatchObject({ icon: "◆", color: "info", label: "in review" })
  expect(styles.failed).toMatchObject({ icon: "✗", color: "error", label: "failed" })
  expect(styles.todo).toMatchObject({ icon: "○", color: "muted", label: "to do" })
  expect(styles.done).toMatchObject({ icon: "✓", color: "success", label: "done" })
  expect(styles.stopped).toMatchObject({ icon: "⏸", color: "warning", label: "stopped" })
})

test("a stage's track fills the stages behind it, colors its own and leaves the rest faint", () => {
  const track = stageTrack("review", PALETTE)
  expect(track.map((cell) => cell.text)).toEqual([
    RUN_TASK_TRACK_REACHED_CELL,
    RUN_TASK_TRACK_REACHED_CELL,
    RUN_TASK_TRACK_REACHED_CELL,
    RUN_TASK_TRACK_REACHED_CELL,
    RUN_TASK_TRACK_PENDING_CELL,
    RUN_TASK_TRACK_PENDING_CELL,
  ])
  expect(track[2].color).toBe("success")
  expect(track[3].color).toBe("info")
  expect(track[4]).toMatchObject({ color: "muted", dim: true })
  // A stage that shares a cell, such as an architect takeover, moves to the develop cell.
  expect(stageTrack("architect", PALETTE)[1]).toMatchObject({
    text: RUN_TASK_TRACK_REACHED_CELL,
    color: "info",
    dim: false,
  })
  // A queued task's stage is on no cell: every cell stays faint.
  expect(stageTrack("queued", PALETTE).every((cell) => cell.dim)).toBe(true)
  expect(stageTrack(undefined, PALETTE).every((cell) => cell.dim)).toBe(true)
})

test("a stage the sidebar does not know draws in the plain text color", () => {
  expect(stageColor("mystery", PALETTE)).toBe("text")
  expect(stageColor("develop", PALETTE)).toBe("accent")
})

/** The bar width the tests draw, and the tallies they fill it with. */
const BAR_WIDTH = 10
const TWO_OF_FIVE_DONE = runTaskTally(["done", "done", "failed", "in_progress", "todo"])
const NO_TASKS = runTaskTally([])
const FILLED_CELLS_OF_TWO_OF_FIVE = 6
const TWO_OF_FOUR_TASKS = 4
const ONE_OF_THREE = 3
const ROOM_OF_TWO = 2

test("the tally counts each status once, and the bar fills done, failed and stopped then the rest", () => {
  expect(TWO_OF_FIVE_DONE).toMatchObject({ done: 2, failed: 1, in_progress: 1, todo: 1 })
  expect(runTaskProgressText(TWO_OF_FIVE_DONE)).toEqual({ counter: "2/5", percent: "40%" })
  expect(runTaskProgressText(NO_TASKS)).toEqual({ counter: "0/0", percent: "–" })
  const bar = progressBar(TWO_OF_FIVE_DONE, BAR_WIDTH, PALETTE)
  const filled = bar.filter((segment) => !segment.empty)
  expect(filled.reduce((sum, segment) => sum + segment.cells, 0)).toBe(FILLED_CELLS_OF_TWO_OF_FIVE)
  expect(bar.at(-1)).toMatchObject({ color: "muted", empty: true })
  expect(progressBar(NO_TASKS, BAR_WIDTH, PALETTE)).toEqual([
    { cells: BAR_WIDTH, color: "muted", empty: true },
  ])
  const cells = bar.map((segment) =>
    (segment.empty ? RUN_TASK_BAR_EMPTY_CELL : RUN_TASK_BAR_FILLED_CELL).repeat(segment.cells),
  )
  expect(cells.join("").length).toBe(BAR_WIDTH)
})

/** The counts each status of the two-of-four and one-of-three fixtures has. */
const TWO_FILLED_COUNTS = [1, 1, 0]
const ONE_OF_THREE_COUNTS = [0, 1, 0]
/** The filled cells the two-of-four fixture's two filled statuses take, by largest remainder. */
const FIRST_FILLED_CELLS = 3
const SECOND_FILLED_CELLS = 2
const TWO_FILLED_SPLIT = [FIRST_FILLED_CELLS, SECOND_FILLED_CELLS, 0]
/** The single filled cell of the one-of-three fixture. */
const ONE_OF_THREE_CELL = [0, 1, 0]

test("filled cells sum to the filled share of the room by the largest remainder", () => {
  // Two of four tasks are filled, so the bar's filled share is 5 of 10 cells, split by remainder.
  expect(runTaskFilledCells(TWO_FILLED_COUNTS, TWO_OF_FOUR_TASKS, BAR_WIDTH)).toEqual(
    TWO_FILLED_SPLIT,
  )
  // A status with tasks never vanishes while an empty cell is left to show it.
  expect(runTaskFilledCells(ONE_OF_THREE_COUNTS, ONE_OF_THREE, ROOM_OF_TWO)).toEqual(
    ONE_OF_THREE_CELL,
  )
})

/** A run one task short of finished, at a share that rounds to a whole bar and to a hundred. */
const NEARLY_ALL_DONE = 19
const NEARLY_ALL_OF_TWO_HUNDRED = 199
const TWO_HUNDRED_TASKS = 200
const ALL_BUT_ONE_CELL = 9

test("the bar keeps an empty cell and the percentage stays under 100% while any task is unfinished", () => {
  const nearlyDone = runTaskTally([
    ...Array.from({ length: NEARLY_ALL_DONE }, () => "done" as const),
    "in_progress",
  ])
  const bar = progressBar(nearlyDone, BAR_WIDTH, PALETTE)
  expect(bar.at(-1)).toEqual({ cells: 1, color: "muted", empty: true })
  expect(runTaskProgressText(nearlyDone).percent).toBe("95%")
  const almostAll = runTaskTally([
    ...Array.from({ length: NEARLY_ALL_OF_TWO_HUNDRED }, () => "done" as const),
    "todo",
  ])
  expect(runTaskProgressText(almostAll)).toEqual({
    counter: `${NEARLY_ALL_OF_TWO_HUNDRED}/${TWO_HUNDRED_TASKS}`,
    percent: "99%",
  })
  // A failed task keeps its cell by taking one from the done cells, never the last cell.
  const withFailure = runTaskTally([
    ...Array.from({ length: NEARLY_ALL_DONE - 1 }, () => "done" as const),
    "failed",
    "in_progress",
  ])
  expect(runTaskFilledCells([NEARLY_ALL_DONE - 1, 1, 0], NEARLY_ALL_DONE + 1, BAR_WIDTH)).toEqual([
    ALL_BUT_ONE_CELL - 1,
    1,
    0,
  ])
  expect(progressBar(withFailure, BAR_WIDTH, PALETTE).at(-1)).toMatchObject({ empty: true })
})

/** One done, one failed and one running task, and the widths around one cell per status. */
const DONE_FAILED_RUNNING = [1, 1, 0]
const THREE_TASKS = 3
const ROOM_OF_THREE = 3
/** One task of each bar status, with and without one more task under way. */
const EVERY_BAR_STATUS = [1, 1, 1]

test("a status with tasks keeps a cell while the width allows one per present status", () => {
  // Width 3 leaves a cell for each of done and failed and the empty cell of the running task.
  expect(runTaskFilledCells(DONE_FAILED_RUNNING, THREE_TASKS, ROOM_OF_THREE)).toEqual([1, 1, 0])
  // Width 2 has one cell to fill beside the empty one: the largest remainder, the first, takes it.
  expect(runTaskFilledCells(DONE_FAILED_RUNNING, THREE_TASKS, ROOM_OF_TWO)).toEqual([1, 0, 0])
  // Every bar status present in fewer cells than statuses: the cells go in order, and with a
  // task under way the last cell stays empty.
  expect(runTaskFilledCells(EVERY_BAR_STATUS, THREE_TASKS, ROOM_OF_TWO)).toEqual([1, 1, 0])
  expect(runTaskFilledCells(EVERY_BAR_STATUS, THREE_TASKS + 1, ROOM_OF_TWO)).toEqual([1, 0, 0])
})
