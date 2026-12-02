import { layoutTaskWaves, timelineView } from "../src/dashboardWaves.ts"
import {
  type TaskWaveView,
  UNRESOLVED_REASONS,
  type WaveRow,
  type WaveTask,
} from "../src/dashboardWaveTypes.ts"

/** A chart row's absolute alignment spaces plus glyph run, empty for rows without a bar. */
export const bar = (row: WaveRow) => {
  if (row.glyphs) {
    return " ".repeat(row.barOffset) + row.glyphs
  }
  return ""
}

export const WIDE_WIDTH = 63
export const COMPACT_WIDTH = 1
export const THREE_WAVE_THRESHOLD = 22
export const STATUS_WIDTH = 19
/** A chart width wide enough for a reason prefix, state suffix and a cut long title. */
export const UNRESOLVED_FIT_WIDTH = 60
/** Repeats of a five-column word, far wider than any label column. */
export const LONG_TITLE_REPEATS = 30
/** The chart's minimum label column, the floor for an unresolved row's label. */
export const MIN_UNRESOLVED_LABEL = 12
/** A title wider than the minimum label column, so its cut is visible. */
export const OVERWIDE_TITLE_LENGTH = 40
/** Columns between the chart label column and the first wave column. */
export const CHART_LABEL_GUTTER = 1
export const DEEP_WAVE_COUNT = 20
/** First wave count with two-digit labels, which need four-column waves. */
export const TWO_DIGIT_WAVE_COUNT = 11
/** Label column, gutter and eleven four-column waves: 12 + 1 + 11 * 4. */
export const TWO_DIGIT_THRESHOLD = 57
/** One or more spaces between header labels; every label must be followed by at least one. */
export const HEADER_SEPARATOR = / +/u
export const UNICODE_LIMIT = 3
export const SHORT_LIMIT = 4
/** Internal resolver helpers the pinned single-call Timeline body must never use. */
export const LAYOUT_RESOLVER_PATTERN = /\b(?:indexNodes|resolveNodes|assignWaves|displayRow)\s*\(/u
/** Group-filtered projection calls the pinned Timeline body must never make. */
export const TASK_FILTER_PATTERN = /tasks\.(?:filter|map)\s*\(/u

export function task(id: string, dependsOn: string[] = [], title = id): WaveTask {
  return { id, title, status: "todo", dependsOn }
}

export function conservationObservations(
  tasks: readonly WaveTask[],
  view: TaskWaveView,
): boolean[] {
  const rows = [...view.waves.flat(), ...view.unresolved]
  const observations = [rows.length === tasks.length]
  for (const input of tasks) {
    const occurrences = tasks.filter((candidate) => candidate === input).length
    observations.push(rows.filter((row) => row.task === input).length === occurrences)
  }
  for (const row of rows) {
    observations.push((row.wave === undefined) === row.reasons.length > 0)
    const ordered = UNRESOLVED_REASONS.filter((reason) => row.reasons.includes(reason))
    observations.push(
      row.reasons.length === ordered.length &&
        row.reasons.every((reason, index) => reason === ordered[index]),
    )
  }
  return observations
}

export const chain = [task("a"), task("b", ["a"]), task("c", ["b"])]
export const expectedHeader = "                                             W1    W2    W3    "
export const expectedChainBars = [
  "                                             ░░░░░░",
  "                                                   ░░░░░░",
  "                                                         ░░░░░░",
]
export const expectedChainLabels = [
  "a: a                                        ",
  "b: b                                        ",
  "c: c                                        ",
]
export const expectedChainLines = [
  "W1 · a: a                                         [○ todo]",
  "W2 · b: b                                         [○ todo]",
  "W3 · c: c                                         [○ todo]",
]

export function streamed(id: string, workstream: string, dependsOn: string[] = []): WaveTask {
  return { ...task(id, dependsOn), workstream }
}

export function rowDisplay(row: WaveRow) {
  return {
    wave: row.wave,
    reasons: row.reasons,
    label: row.label,
    bar: bar(row),
    line: row.line,
  }
}

/** Collision-free workstream identity of one row, matching the pinned fallback policy. */
export function workstreamIdentityKey(workstream: string | undefined): string {
  if (workstream === undefined || workstream.trim() === "") {
    return JSON.stringify({ ungrouped: true })
  }
  return JSON.stringify({ workstream })
}

/** Whole-plan layout versus partitioned-view agreement observations at one width. */
export function timelinePartitionObservations(
  inputs: readonly WaveTask[],
  width: number,
): boolean[] {
  const layout = layoutTaskWaves(inputs, width)
  const view = timelineView(inputs, width)
  const ordered = [...layout.waves.flat(), ...layout.unresolved]
  const observations = [view.mode === layout.mode, view.header === layout.header]
  for (const group of view.groups) {
    const expected = ordered.filter(
      (row) => workstreamIdentityKey(row.task.workstream) === group.key,
    )
    observations.push(Bun.deepEquals(group.rows.map(rowDisplay), expected.map(rowDisplay)))
    for (const [index, row] of group.rows.entries()) {
      observations.push(row.task === expected[index]?.task)
    }
  }
  return observations
}
