/**
 * How a run's task states and stages are drawn in the OpenCode TUI run panel, in the host's
 * theme: each status's mark and the color it takes, each stage's color, and the progress bar.
 * The vocabulary and the arithmetic come from the shared run view
 * (`@makina/core/runTaskView.ts`), so a task reads the same in both hosts; the colors are the
 * OpenCode theme's own tokens, so they follow the person's theme.
 */

import type { DashboardTask } from "@makina/core/dashboardTypes.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "@makina/core/externalKeys.ts"
import {
  RUN_TASK_MARKS,
  type RunTaskStatus,
  type RunTaskTally,
  runTaskBarSegments,
} from "@makina/core/runTaskView.ts"
import type { TaskLogKind } from "@makina/core/taskLog.ts"
import type { RGBA } from "@opentui/core"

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

/** One run of the run's progress bar: how many cells it spans, its color, and whether it is the empty rest. */
interface BarSegment {
  readonly cells: number
  readonly color: RGBA | string
  readonly empty: boolean
}

/** The palette color each kind of card log line is drawn in. */
const LOG_KIND_COLORS: Readonly<Record<TaskLogKind, keyof SidebarPalette>> = {
  stage: "info",
  output: "muted",
  queued: "warning",
}

/** The palette color of a card log line of `kind`. */
function logLineColor(kind: TaskLogKind, palette: SidebarPalette): RGBA | string {
  return palette[LOG_KIND_COLORS[kind]]
}

/** The palette text tone of a card log line's words: a gate's output is quiet, the rest plain. */
const LOG_TEXT_TONES: Readonly<Record<TaskLogKind, "muted" | "text">> = {
  stage: "text",
  output: "muted",
  queued: "text",
}

/** The palette color of a card log line's words. */
function logTextColor(kind: TaskLogKind, palette: SidebarPalette): RGBA | string {
  return palette[LOG_TEXT_TONES[kind]]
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

/** The palette entry each stage the panel knows is drawn in. */
const STAGE_HUES: Readonly<Record<string, keyof SidebarPalette>> = {
  queued: "muted",
  setup: "muted",
  develop: "accent",
  architect: "info",
  fix: "info",
  repair: "info",
  amend: "warning",
  gate: "warning",
  gates: "warning",
  review: "info",
  land: "warning",
  deliver: "warning",
  teardown: "success",
}

/** The palette entry of a stage, or undefined for a stage the panel does not know. */
function stageHue(stage: string): keyof SidebarPalette | undefined {
  return STAGE_HUES[stage]
}

/** The color a stage takes; a stage the sidebar does not know draws in the plain text color. */
function stageColor(stage: string, palette: SidebarPalette): RGBA | string {
  return palette[stageHue(stage) ?? "text"]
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

export type { BarSegment, SidebarPalette }
export {
  logLineColor,
  logTextColor,
  progressBar,
  sidebarTaskStatus,
  spanProps,
  stageColor,
  stageHue,
  taskStyles,
}
