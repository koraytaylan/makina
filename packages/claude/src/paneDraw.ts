/**
 * What the dashboard pane draws in Claude Code's own theme: each task status's color for the progress
 * bar, each stage's color, a card log line's glyph and the text cut that fits a row. The arithmetic of
 * the bar comes from the shared run view (`../runTaskView.ts`), so this host's pane and the other host's
 * sidebar read the same; only the colors are Claude Code theme keys, so they follow the person's theme.
 */

import { truncateLabel } from "../../core/src/displayWidth.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../../core/src/externalKeys.ts"
import {
  type RunTaskStatus,
  type RunTaskTally,
  runTaskBarSegments,
} from "../../core/src/runTaskView.ts"
import { TASK_LOG_GLYPHS, type TaskLogKind } from "../../core/src/taskLog.ts"

/** The theme color of the bar's empty run and of quiet text. */
const SUBTLE_COLOR = "subtle"

/** The theme color of a stage the pane has no color for. */
const TEXT_COLOR = "text"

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
 * The progress bar `width` cells wide (at least one): one colored run per filled status in
 * the bar's status order, then the empty rest. With no tasks the whole bar is empty.
 */
function progressBar(tally: RunTaskTally, width: number): BarSegment[] {
  return runTaskBarSegments(tally, width).map(({ cells, status }) => {
    if (status === undefined) {
      return { cells, color: SUBTLE_COLOR, empty: true }
    }
    return { cells, color: STATUS_COLORS[status], empty: false }
  })
}

/**
 * `text` cut to at most `width` terminal display columns on a grapheme boundary, ending with an
 * ellipsis when cut; nonpositive room yields the empty string.
 */
function truncate(text: string, width: number): string {
  return truncateLabel(text, width)
}

/** The parts of `parts` a row has, joined as one detail. */
function detailOf(parts: readonly (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined).join(" · ")
}

export type { BarSegment }
export { detailOf, logLineStyle, progressBar, SUBTLE_COLOR, stageColor, truncate }
