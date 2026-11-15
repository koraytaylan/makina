/**
 * How a live run's task states and stages are drawn in the OpenCode TUI run panel, in the
 * host's theme: each status's mark and the color it takes, each stage's color, and the
 * cells of the six-stage track. The vocabulary and the arithmetic come from the shared
 * run view (`../runTaskView.ts`), so a task reads the same as in the second host's pane;
 * the colors are the OpenCode theme's own tokens, so they follow the person's theme.
 */

import { type RGBA, TextAttributes } from "@opentui/core"
import type { DashboardTask } from "../dashboardTypes.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "../externalKeys.ts"
import {
  RUN_TASK_MARKS,
  type RunTaskStatus,
  type RunTaskTally,
  runTaskBarSegments,
  runTaskTrack,
} from "../runTaskView.ts"

/** The theme tokens the sidebar resolves its colors from. */
interface SidebarPalette {
  readonly accent: RGBA | string
  readonly muted: RGBA | string
  readonly success: RGBA | string
  readonly error: RGBA | string
  readonly warning: RGBA | string
  readonly info: RGBA | string
  readonly text: RGBA | string
}

/** One cell of a task's stage track, with the color the sidebar draws it in. */
interface TrackCell {
  readonly text: string
  readonly color: RGBA | string
  readonly dim: boolean
}

/** One run of the run's progress bar: how many cells it spans, its color, and whether it is the empty rest. */
interface BarSegment {
  readonly cells: number
  readonly color: RGBA | string
  readonly empty: boolean
}

/** One live run's task, with the plan it belongs to. */
interface LiveTask {
  readonly task: DashboardTask
  readonly plan: string
  readonly status: RunTaskStatus
  /** Why the task failed, when its run recorded a cause. */
  readonly cause?: string
  /** The note, model and stage clock of the task's stage, from the run's stage record; empty without one. */
  readonly detail: string
}

/**
 * The props of one styled run of text inside a `<text>`: OpenTUI's text nodes, which take
 * their color and attributes directly. The props are spread onto the `<span>`, because the
 * host's `SpanProps` type names neither.
 */
function spanProps(
  fg: RGBA | string,
  attributes?: number,
): { fg: RGBA | string; attributes?: number } {
  if (attributes === undefined) {
    return { fg }
  }
  return { fg, attributes }
}

/** The text attribute a track cell is drawn with: faint for a pending stage, plain otherwise. */
function cellAttributes(cell: TrackCell): number {
  if (cell.dim) {
    return TextAttributes.DIM
  }
  return TextAttributes.NONE
}

/** The theme color of each task status. */
function statusColors(palette: SidebarPalette): Readonly<Record<RunTaskStatus, RGBA | string>> {
  return {
    [IN_PROGRESS_KEY]: palette.accent,
    [IN_REVIEW_KEY]: palette.info,
    failed: palette.error,
    todo: palette.muted,
    unknown: palette.warning,
    done: palette.success,
    stopped: palette.warning,
  }
}

/** The status a dashboard task shows in the sidebar; a gated packet never runs, so it reads as to do. */
function sidebarTaskStatus(task: Pick<DashboardTask, "status" | "gated">): RunTaskStatus {
  if (task.gated === true) {
    return "todo"
  }
  return task.status
}

/** The color a stage takes; a stage the sidebar does not know draws in the plain text color. */
function stageColor(stage: string, palette: SidebarPalette): RGBA | string {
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
  return colors[stage] ?? palette.text
}

/**
 * One cell per track stage: the ones behind `stage` in the done color, its own in its color, the
 * rest faint. A stage on no cell, as a queued task's, leaves all six faint.
 */
function stageTrack(stage: string | undefined, palette: SidebarPalette): TrackCell[] {
  return runTaskTrack(stage).map((cell) => {
    if (cell.kind === "reached") {
      return { text: cell.text, color: palette.success, dim: false }
    }
    if (cell.kind === "current") {
      return { text: cell.text, color: stageColor(stage ?? "", palette), dim: false }
    }
    return { text: cell.text, color: palette.muted, dim: true }
  })
}

/**
 * The progress bar `width` cells wide (at least one): one colored run per filled status in
 * the bar's status order, then the empty rest. With no tasks the whole bar is empty.
 */
function progressBar(tally: RunTaskTally, width: number, palette: SidebarPalette): BarSegment[] {
  const colors = statusColors(palette)
  return runTaskBarSegments(tally, width).map((segment) => ({
    cells: segment.cells,
    color: segment.status === undefined ? palette.muted : colors[segment.status],
    empty: segment.status === undefined,
  }))
}

/** Each status's mark, theme color and tally label; the mark and label are the shared ones. */
function taskStyles(
  palette: SidebarPalette,
): Readonly<Record<RunTaskStatus, { icon: string; color: RGBA | string; label: string }>> {
  const colors = statusColors(palette)
  return Object.fromEntries(
    (Object.keys(RUN_TASK_MARKS) as RunTaskStatus[]).map((status) => [
      status,
      {
        icon: RUN_TASK_MARKS[status].icon,
        color: colors[status],
        label: RUN_TASK_MARKS[status].label,
      },
    ]),
  ) as Record<RunTaskStatus, { icon: string; color: RGBA | string; label: string }>
}

export type { BarSegment, LiveTask, SidebarPalette, TrackCell }
export {
  cellAttributes,
  progressBar,
  sidebarTaskStatus,
  spanProps,
  stageColor,
  stageTrack,
  taskStyles,
}
