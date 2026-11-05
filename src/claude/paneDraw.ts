/**
 * What the dashboard pane draws, as plain values: the spinner, each task status's icon, color and
 * label, the task groups the pane lists, the progress bar's segments and the text cut that fits a
 * row. Pure, so the mod can load it and the arithmetic is tested without a surface. Colors are
 * Claude Code theme keys, so they follow the person's theme.
 */

import { codePointPrefix } from "../excerpt.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../externalKeys.ts"
import type { PaneTally, PaneTask, PaneTaskStatus } from "./paneModel.ts"

/** The spinner's frames; the refresh tick advances it one frame per refresh. */
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const

/** The mark a cut row ends with. */
const ELLIPSIS = "…"

/** The cell a bar's filled and empty runs are drawn with. */
const FILLED_CELL = "█"
const EMPTY_CELL = "░"

/** The theme color of the bar's empty run and of quiet text. */
const SUBTLE_COLOR = "subtle"

const PERCENT = 100

/** How one task status is drawn: its icon, theme color and tally label. */
interface StatusStyle {
  readonly icon: string
  readonly color: string
  readonly label: string
}

const TASK_STYLES: Readonly<Record<PaneTaskStatus, StatusStyle>> = {
  [IN_PROGRESS_KEY]: { icon: "●", color: "suggestion", label: "running" },
  [IN_REVIEW_KEY]: { icon: "◆", color: "autoAccept", label: "in review" },
  failed: { icon: "✗", color: "error", label: "failed" },
  todo: { icon: "○", color: SUBTLE_COLOR, label: "to do" },
  unknown: { icon: "?", color: "warning", label: "unknown" },
  done: { icon: "✓", color: "success", label: "done" },
}

/** The task groups the pane lists, in order, each with the statuses it holds. */
const TASK_GROUPS: readonly {
  readonly title: string
  readonly statuses: readonly PaneTaskStatus[]
}[] = [
  { title: "RUNNING", statuses: ["in_progress", "in_review"] },
  { title: "WAITING", statuses: ["todo", "unknown"] },
  { title: "DONE", statuses: ["done", "failed"] },
]

/** The statuses the bar fills, in the order of its runs: finished work first, then work under way. */
const BAR_STATUSES: readonly PaneTaskStatus[] = ["done", "failed", "in_review", "in_progress"]

/** The order the tally under the bar lists the statuses in: the bar's own, then the work still to do. */
const TALLY_ORDER: readonly PaneTaskStatus[] = [...BAR_STATUSES, "todo", "unknown"]

/** One run of the progress bar: how many cells it spans, its color, and whether it is the empty rest. */
interface BarSegment {
  readonly cells: number
  readonly color: string
  readonly empty: boolean
}

/** The spinner frame of one refresh count; any integer, negative included, picks a frame. */
function spinnerFrame(frame: number): string {
  const index = ((Math.trunc(frame) % SPINNER.length) + SPINNER.length) % SPINNER.length
  return SPINNER[index]
}

/**
 * `text` cut to at most `width` code points' room, ending with an ellipsis when cut; a cut never
 * splits a surrogate pair, and no room yields the empty string. Display width is left to the
 * surface's own end truncation.
 */
function truncate(text: string, width: number): string {
  const room = Math.max(0, Math.floor(width))
  if (text.length <= room) {
    return text
  }
  if (room === 0) {
    return ""
  }
  return `${codePointPrefix(text, room - ELLIPSIS.length)}${ELLIPSIS}`
}

/** The tasks of `rows` whose status is one of `statuses`, in their order. */
function tasksWith(rows: readonly PaneTask[], statuses: readonly PaneTaskStatus[]): PaneTask[] {
  return rows.filter((task) => statuses.includes(task.status))
}

/** How many tasks the tally counts in all. */
function tallyTotal(tally: PaneTally): number {
  return Object.values(tally).reduce((sum, count) => sum + count, 0)
}

/** The bar's counter and percentage: done tasks of all, and that share rounded, or a dash with none. */
function progressText(tally: PaneTally): { counter: string; percent: string } {
  const total = tallyTotal(tally)
  if (total === 0) {
    return { counter: "0/0", percent: "–" }
  }
  return {
    counter: `${tally.done}/${total}`,
    percent: `${Math.round((tally.done / total) * PERCENT)}%`,
  }
}

/** Cells per filled status by the largest remainder, so they sum to the filled share of `room`. */
function filledCells(counts: readonly number[], total: number, room: number): number[] {
  const exact = counts.map((count) => (count / total) * room)
  const cells = exact.map(Math.floor)
  const filled = counts.reduce((sum, count) => sum + count, 0)
  const target = Math.min(room, Math.round((filled / total) * room))
  const order = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((left, right) => right.remainder - left.remainder)
  let used = cells.reduce((sum, count) => sum + count, 0)
  for (const { index } of order) {
    if (used >= target) {
      break
    }
    cells[index] += 1
    used += 1
  }
  // A status with tasks never vanishes while an empty cell is left to show it.
  counts.forEach((count, index) => {
    if (count > 0 && cells[index] === 0 && used < room) {
      cells[index] = 1
      used += 1
    }
  })
  return cells
}

/**
 * The progress bar `width` cells wide (at least one): one colored run per filled status in
 * BAR_STATUSES order, then the empty rest. With no tasks the whole bar is empty.
 */
function progressBar(tally: PaneTally, width: number): BarSegment[] {
  const room = Math.max(1, Math.floor(width))
  const total = tallyTotal(tally)
  if (total === 0) {
    return [{ cells: room, color: SUBTLE_COLOR, empty: true }]
  }
  const cells = filledCells(
    BAR_STATUSES.map((status) => tally[status]),
    total,
    room,
  )
  const segments = BAR_STATUSES.map((status, index) => ({
    cells: cells[index],
    color: TASK_STYLES[status].color,
    empty: false,
  })).filter((segment) => segment.cells > 0)
  const rest = room - cells.reduce((sum, count) => sum + count, 0)
  if (rest > 0) {
    segments.push({ cells: rest, color: SUBTLE_COLOR, empty: true })
  }
  return segments
}

export type { BarSegment, StatusStyle }
export {
  EMPTY_CELL,
  FILLED_CELL,
  progressBar,
  progressText,
  SPINNER,
  SUBTLE_COLOR,
  spinnerFrame,
  TALLY_ORDER,
  TASK_GROUPS,
  TASK_STYLES,
  tallyTotal,
  tasksWith,
  truncate,
}
