/**
 * How a live run's task states and stages are drawn in the OpenCode TUI sidebar, as plain values:
 * each status's mark, the color it takes from the theme, each stage's color and its cell of the
 * six-stage track. Pure, so the sidebar's arithmetic is tested without a renderer. Colors are
 * resolved theme tokens, so they follow the person's theme.
 */

import type { RGBA } from "@opentui/core"
import type { DashboardTask } from "../dashboardTypes.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../externalKeys.ts"

/** The bar's filled and empty cell. */
const FILLED_CELL = "█"
const EMPTY_CELL = "░"

/** A percentage's whole. */
const PERCENT = 100

/** The cells a stage track is drawn with: reached, current, and still ahead. */
const REACHED_TRACK_CELL = "━━"
const PENDING_TRACK_CELL = "──"

/** The six stages of a task's track, in order; a stage not on the track maps onto another's cell. */
const TRACK_STAGES = ["setup", "develop", "gates", "review", "land", "teardown"] as const

/** The track stage of a stage that shares another's cell. */
const TRACK_STAGE_OF: Readonly<Record<string, (typeof TRACK_STAGES)[number]>> = {
  architect: "develop",
  amend: "develop",
  fix: "develop",
  repair: "develop",
}

/** The task statuses the sidebar marks, mapped to the theme token they take. */
type TaskMark = "running" | "review" | "failed" | "todo" | "unknown" | "done" | "stopped"

/** How one task status is drawn: its mark and the theme tokens for its text color. */
interface TaskStyle {
  readonly icon: string
  readonly color: RGBA | string
  readonly label: string
}

/** The theme tokens the sidebar resolves its colors from. */
interface SidebarPalette {
  readonly accent: RGBA | string
  readonly muted: RGBA | string
  readonly success: RGBA | string
  readonly error: RGBA | string
  readonly warning: RGBA | string
  readonly info: RGBA | string
}

/** The status a dashboard task shows in the sidebar, from its packet status and its run stage. */
function sidebarTaskStatus(task: Pick<DashboardTask, "status" | "gated">): TaskMark {
  if (task.gated === true) {
    return "todo"
  }
  if (task.status === IN_PROGRESS_KEY) {
    return "running"
  }
  if (task.status === IN_REVIEW_KEY) {
    return "review"
  }
  return task.status
}

/** Each status's mark, theme color token and tally label. */
function taskStyles(palette: SidebarPalette): Readonly<Record<TaskMark, TaskStyle>> {
  return {
    running: { icon: "●", color: palette.accent, label: "running" },
    review: { icon: "◆", color: palette.info, label: "in review" },
    failed: { icon: "✗", color: palette.error, label: "failed" },
    todo: { icon: "○", color: palette.muted, label: "to do" },
    unknown: { icon: "?", color: palette.warning, label: "unknown" },
    done: { icon: "✓", color: palette.success, label: "done" },
    stopped: { icon: "⏸", color: palette.warning, label: "stopped" },
  }
}

/** The color a stage takes; a stage the sidebar does not know draws in the plain text color. */
function stageColor(stage: string, palette: SidebarPalette, text: RGBA | string): RGBA | string {
  const colors: Readonly<Record<string, RGBA | string>> = {
    queued: palette.muted,
    setup: palette.muted,
    develop: palette.accent,
    architect: palette.info,
    fix: palette.info,
    repair: palette.info,
    amend: palette.warning,
    gate: palette.warning,
    gates: palette.warning,
    review: palette.info,
    land: palette.warning,
    teardown: palette.success,
  }
  return colors[stage] ?? text
}

/** One cell of a task's stage track. */
interface TrackCell {
  readonly text: string
  readonly color: RGBA | string
  readonly dim: boolean
}

/**
 * One cell per track stage: the ones behind `stage` in the done color, its own in its color, the
 * rest faint. A stage on no cell, as a queued task's, leaves all six faint.
 */
function stageTrack(
  stage: string | undefined,
  palette: SidebarPalette,
  text: RGBA | string,
): TrackCell[] {
  const current =
    stage === undefined
      ? -1
      : TRACK_STAGES.findIndex((name) => name === (TRACK_STAGE_OF[stage] ?? stage))
  return TRACK_STAGES.map((_, index) => {
    if (index < current) {
      return { text: REACHED_TRACK_CELL, color: palette.success, dim: false }
    }
    if (index === current && stage !== undefined) {
      return { text: REACHED_TRACK_CELL, color: stageColor(stage, palette, text), dim: false }
    }
    return { text: PENDING_TRACK_CELL, color: palette.muted, dim: true }
  })
}

/** One segment of the run's progress bar: how many cells it spans, its color, and whether it is the empty rest. */
interface BarSegment {
  readonly cells: number
  readonly color: RGBA | string
  readonly empty: boolean
}

/** The statuses the bar fills, and the order the tally lists them in. */
const BAR_STATUSES: readonly TaskMark[] = ["done", "failed", "stopped"]
const TALLY_ORDER: readonly TaskMark[] = [...BAR_STATUSES, "running", "review", "todo", "unknown"]

/** How many tasks hold each status, in the tally's order, with a task in review counted as running. */
function tallyOf(
  tasks: readonly { status: TaskMark }[],
): Partial<Record<TaskMark, number>> & { total: number } {
  const tally: Record<string, number> = { total: tasks.length }
  for (const task of tasks) {
    tally[task.status] = (tally[task.status] ?? 0) + 1
  }
  return tally as Partial<Record<TaskMark, number>> & { total: number }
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
 * {@link BAR_STATUSES} order, then the empty rest. With no tasks the whole bar is empty.
 */
function progressBar(
  tally: Partial<Record<TaskMark, number>> & { total: number },
  width: number,
  palette: SidebarPalette,
): BarSegment[] {
  const room = Math.max(1, Math.floor(width))
  const styles = taskStyles(palette)
  if (tally.total === 0) {
    return [{ cells: room, color: palette.muted, empty: true }]
  }
  const cells = filledCells(
    BAR_STATUSES.map((status) => tally[status] ?? 0),
    tally.total,
    room,
  )
  const segments = BAR_STATUSES.map((status, index) => ({
    cells: cells[index],
    color: styles[status].color,
    empty: false,
  })).filter((segment) => segment.cells > 0)
  const rest = room - cells.reduce((sum, count) => sum + count, 0)
  if (rest > 0) {
    segments.push({ cells: rest, color: palette.muted, empty: true })
  }
  return segments
}

/** The bar's counter and percentage: done tasks of all, and that share rounded, or a dash with none. */
function progressText(tally: { done?: number; total: number }): {
  counter: string
  percent: string
} {
  if (tally.total === 0) {
    return { counter: "0/0", percent: "–" }
  }
  return {
    counter: `${tally.done ?? 0}/${tally.total}`,
    percent: `${Math.round(((tally.done ?? 0) / tally.total) * PERCENT)}%`,
  }
}

export type { BarSegment, SidebarPalette, TaskMark, TaskStyle, TrackCell }
export {
  BAR_STATUSES,
  EMPTY_CELL,
  FILLED_CELL,
  filledCells,
  PENDING_TRACK_CELL,
  progressBar,
  progressText,
  REACHED_TRACK_CELL,
  sidebarTaskStatus,
  stageColor,
  stageTrack,
  TALLY_ORDER,
  tallyOf,
  taskStyles,
}
