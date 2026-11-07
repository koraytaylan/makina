/**
 * What the dashboard pane draws, as plain values: the spinner, each run state's and task status's
 * mark and color, each stage's color and track, the task groups the pane lists, the progress bar's
 * segments and the text cut that fits a row. Pure, so the mod can load it and the arithmetic is
 * tested without a surface. Colors are Claude Code theme keys, so they follow the person's theme.
 */

import { codePointPrefix } from "../excerpt.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../externalKeys.ts"
import type { PaneRunState, PaneTally, PaneTask, PaneTaskStatus } from "./paneModel.ts"

/** The spinner's frames; the refresh tick advances it one frame per refresh. */
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const

/** The mark a cut row ends with. */
const ELLIPSIS = "…"

/** The cell a bar's filled and empty runs are drawn with. */
const FILLED_CELL = "█"
const EMPTY_CELL = "░"

/** The theme color of the bar's empty run and of quiet text. */
const SUBTLE_COLOR = "subtle"

/** The theme color of a stage the pane has no color for. */
const TEXT_COLOR = "text"

/** The cells of a card's track: a reached stage's, and a stage still ahead. */
const REACHED_TRACK_CELL = "━━"
const PENDING_TRACK_CELL = "──"

const PERCENT = 100

/** How a task group draws its rows. */
type TaskRowKind = "card" | "waiting" | "finished"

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
  stopped: { icon: "⏸", color: "warning", label: "stopped" },
}

/** The header's mark, label and color per run state; a running state's mark is the spinner. */
const RUN_STATE_STYLES: Readonly<
  Record<PaneRunState, { readonly mark?: string; readonly label: string; readonly color: string }>
> = {
  idle: { mark: "○", label: "idle", color: SUBTLE_COLOR },
  running: { label: "running", color: "suggestion" },
  stopping: { mark: "◼", label: "stopping", color: "warning" },
  error: { mark: "✗", label: "error", color: "error" },
}

/** The color of each stage a card can show. */
const STAGE_COLORS: Readonly<Record<string, string>> = {
  queued: SUBTLE_COLOR,
  setup: SUBTLE_COLOR,
  develop: "suggestion",
  architect: "claude",
  fix: "claude",
  repair: "claude",
  amend: "remember",
  gates: "planMode",
  review: "autoAccept",
  land: "warning",
  teardown: "success",
}

/** The six stages of a card's track, in order. */
const TRACK_STAGES = ["setup", "develop", "gates", "review", "land", "teardown"] as const

/** The track stage of a stage that shares another's cell. */
const TRACK_STAGE_OF: Readonly<Record<string, (typeof TRACK_STAGES)[number]>> = {
  architect: "develop",
  amend: "develop",
  fix: "develop",
  repair: "develop",
}

/** The task groups the pane lists, in order, each with how it draws a row and the statuses it holds. */
const TASK_GROUPS: readonly {
  readonly title: string
  readonly row: TaskRowKind
  readonly statuses: readonly PaneTaskStatus[]
}[] = [
  { title: "RUNNING", row: "card", statuses: ["in_progress", "in_review"] },
  { title: "WAITING", row: "waiting", statuses: ["todo", "unknown"] },
  { title: "DONE", row: "finished", statuses: ["done", "failed", "stopped"] },
]

/** The statuses the bar fills, in the order of its runs: only finished work, as the band counts it. */
const BAR_STATUSES: readonly PaneTaskStatus[] = ["done", "failed", "stopped"]

/**
 * The order the tally under the bar lists the statuses in: the bar's own, then the work under way
 * and still to do. A task in review is running, as the RUNNING group lists it.
 */
const TALLY_ORDER: readonly PaneTaskStatus[] = [...BAR_STATUSES, "in_progress", "todo", "unknown"]

/** One run of the progress bar: how many cells it spans, its color, and whether it is the empty rest. */
interface BarSegment {
  readonly cells: number
  readonly color: string
  readonly empty: boolean
}

/** One cell of a card's track. */
interface TrackCell {
  readonly text: string
  readonly color: string
  readonly dim: boolean
}

/** The spinner frame of one refresh count; any integer, negative included, picks a frame. */
function spinnerFrame(frame: number): string {
  const index = ((Math.trunc(frame) % SPINNER.length) + SPINNER.length) % SPINNER.length
  return SPINNER[index]
}

/** The color of a stage; a stage the pane does not know draws in plain text color. */
function stageColor(stage: string): string {
  return STAGE_COLORS[stage] ?? TEXT_COLOR
}

/**
 * One cell per track stage: the ones behind `stage` in the done color, its own in its color, the
 * rest faint. A stage on no cell, as a queued task's, leaves all six faint; a corrected task's stage
 * moves back to its real cell, so a later cell goes faint again.
 */
function stageTrack(stage: string): TrackCell[] {
  const current = TRACK_STAGES.findIndex((name) => name === (TRACK_STAGE_OF[stage] ?? stage))
  return TRACK_STAGES.map((_, index) => {
    if (index < current) {
      return { text: REACHED_TRACK_CELL, color: "success", dim: false }
    }
    if (index === current) {
      return { text: REACHED_TRACK_CELL, color: stageColor(stage), dim: false }
    }
    return { text: PENDING_TRACK_CELL, color: SUBTLE_COLOR, dim: true }
  })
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

/** The parts of `parts` a row has, joined as one detail. */
function detailOf(parts: readonly (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined).join(" · ")
}

/** The tasks of `rows` whose status is one of `statuses`, in their order. */
function tasksWith(rows: readonly PaneTask[], statuses: readonly PaneTaskStatus[]): PaneTask[] {
  return rows.filter((task) => task.scope === undefined && statuses.includes(task.status))
}

/** How many tasks the tally counts in all. */
function tallyTotal(tally: PaneTally): number {
  return Object.values(tally).reduce((sum, count) => sum + count, 0)
}

/** How many tasks the tally line shows under `status`, which counts a task in review as running. */
function tallyCount(tally: PaneTally, status: PaneTaskStatus): number {
  if (status === IN_PROGRESS_KEY) {
    return tally[IN_PROGRESS_KEY] + tally[IN_REVIEW_KEY]
  }
  return tally[status]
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

export type { BarSegment, StatusStyle, TaskRowKind, TrackCell }
export {
  detailOf,
  EMPTY_CELL,
  FILLED_CELL,
  PENDING_TRACK_CELL,
  progressBar,
  progressText,
  REACHED_TRACK_CELL,
  RUN_STATE_STYLES,
  SPINNER,
  SUBTLE_COLOR,
  spinnerFrame,
  stageColor,
  stageTrack,
  TALLY_ORDER,
  TASK_GROUPS,
  TASK_STYLES,
  tallyCount,
  tallyTotal,
  tasksWith,
  truncate,
}
