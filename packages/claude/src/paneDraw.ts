/**
 * What the dashboard pane draws in Claude Code's own theme: each run state's and task
 * status's mark and color, each stage's color, and the text cut that fits a row. The
 * vocabulary and the arithmetic of the pane come from the shared run view
 * (`../runTaskView.ts`), so this host's pane and the other host's sidebar read the
 * same; only the colors are Claude Code theme keys, so they follow the person's theme.
 */

import { codePointPrefix } from "../../core/src/excerpt.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../../core/src/externalKeys.ts"
import {
  RUN_TASK_MARKS,
  RUN_TASK_STATUSES,
  type RunTaskStatus,
  type RunTaskTally,
  runTaskBarSegments,
  runTaskTrack,
} from "../../core/src/runTaskView.ts"
import { TASK_LOG_GLYPHS, type TaskLogKind } from "../../core/src/taskLog.ts"
import type { PaneRunState, PaneTask, PaneTaskStatus } from "./paneModel.ts"

/** The mark a cut row ends with. */
const ELLIPSIS = "…"

/** The theme color of the bar's empty run and of quiet text. */
const SUBTLE_COLOR = "subtle"

/** The theme color of a stage the pane has no color for. */
const TEXT_COLOR = "text"

/** How one task status is drawn: its icon, theme color and tally label. */
interface StatusStyle {
  readonly icon: string
  readonly color: string
  readonly label: string
}

/** The theme color of each task status. */
const STATUS_COLORS: Readonly<Record<RunTaskStatus, string>> = {
  [IN_PROGRESS_KEY]: "suggestion",
  [IN_REVIEW_KEY]: "autoAccept",
  failed: "error",
  todo: SUBTLE_COLOR,
  unknown: "warning",
  done: "success",
  stopped: "warning",
}

/** The theme color of each kind of card log line; a gate's output is quiet text, a queued gate a warning. */
const LOG_LINE_COLORS: Readonly<Record<TaskLogKind, string>> = {
  stage: "suggestion",
  output: TEXT_COLOR,
  queued: "warning",
}

/** The glyph and theme color a card log line is drawn with. */
function logLineStyle(kind: TaskLogKind): { readonly glyph: string; readonly color: string } {
  return { glyph: TASK_LOG_GLYPHS[kind], color: LOG_LINE_COLORS[kind] }
}

/** Each status's mark, theme color and tally label; the mark and label are the shared ones. */
const TASK_STYLES: Readonly<Record<PaneTaskStatus, StatusStyle>> = Object.fromEntries(
  RUN_TASK_STATUSES.map((status) => [
    status,
    {
      icon: RUN_TASK_MARKS[status].icon,
      color: STATUS_COLORS[status],
      label: RUN_TASK_MARKS[status].label,
    },
  ]),
) as Record<PaneTaskStatus, StatusStyle>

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
  deliver: "warning",
  teardown: "success",
}

/** One cell of a card's track, with the color the pane draws it in. */
interface TrackCell {
  readonly text: string
  readonly color: string
  readonly dim: boolean
}

/** One run of the progress bar: how many cells it spans, its color, and whether it is the empty rest. */
interface BarSegment {
  readonly cells: number
  readonly color: string
  readonly empty: boolean
}

/** The color of a stage; a stage the pane does not know draws in plain text color. */
function stageColor(stage: string): string {
  return STAGE_COLORS[stage] ?? TEXT_COLOR
}

/**
 * The cells of a card's stage track: the ones behind `stage` in the done color, its own in its
 * color, the rest faint. A stage on no cell, as a queued task's, leaves all six faint.
 */
function stageTrack(stage: string): TrackCell[] {
  return runTaskTrack(stage).map((cell) => {
    if (cell.kind === "reached") {
      return { text: cell.text, color: "success", dim: false }
    }
    if (cell.kind === "current") {
      return { text: cell.text, color: stageColor(stage), dim: false }
    }
    return { text: cell.text, color: SUBTLE_COLOR, dim: true }
  })
}

/**
 * The progress bar `width` cells wide (at least one): one colored run per filled status in
 * the bar's status order, then the empty rest. With no tasks the whole bar is empty.
 */
function progressBar(tally: RunTaskTally, width: number): BarSegment[] {
  return runTaskBarSegments(tally, width).map((segment) => ({
    cells: segment.cells,
    color: segment.status === undefined ? SUBTLE_COLOR : STATUS_COLORS[segment.status],
    empty: segment.status === undefined,
  }))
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

export type { BarSegment, StatusStyle, TrackCell }
export {
  detailOf,
  logLineStyle,
  progressBar,
  RUN_STATE_STYLES,
  SUBTLE_COLOR,
  stageColor,
  stageTrack,
  TASK_STYLES,
  tasksWith,
  truncate,
}
