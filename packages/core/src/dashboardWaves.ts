import { compareCodeUnits } from "./compare.ts"
import { taskStateLabel, taskTitleLabel } from "./dashboardTaskStatus.ts"
import { indexNodes, type Node, resolveNodes } from "./dashboardWaveGraph.ts"
import { displayWidth, padLabel, truncateLabel } from "./dashboardWaveLabels.ts"
import {
  type TaskWaveView,
  type TimelineGroup,
  type TimelineView,
  UNRESOLVED_REASONS,
  type WaveRow,
  type WaveStatus,
  type WaveTask,
} from "./dashboardWaveTypes.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "./externalKeys.ts"

const WAVE_STATUS_GLYPHS: Record<WaveStatus, string> = {
  todo: "░",
  [IN_PROGRESS_KEY]: "▓",
  [IN_REVIEW_KEY]: "▒",
  done: "█",
  failed: "×",
  unknown: "?",
}

const WAVE_COLUMN_MIN = 3
const WAVE_COLUMN_MAX = 6
/** Header label characters around the wave number: the `W` prefix and one trailing space. */
const WAVE_LABEL_FRAME = 2
const LABEL_COLUMN_MIN = 12
const LABEL_GUTTER = 1
const COMPACT_LABEL_LIMIT = 26
/** Separator between a row's wave or reason prefix and its label. */
const LINE_SEPARATOR = " · "
const TIMELINE_SUBTITLE = "Timeline — logical order, not elapsed time"
/** Heading of the fallback group holding tasks that declare no workstream. */
const TIMELINE_UNGROUPED_LABEL = "No workstream"

interface Geometry {
  /** Normalized view width in display columns. */
  width: number
  chart: boolean
  labelWidth: number
  waveColumnWidth: number
}

/**
 * Narrowest wave column that still fits its header label: the `W` prefix, the
 * widest wave number and one separating space, so `W10` never runs into `W11`
 * and no label overflows past its bar column.
 */
function minimumWaveColumn(waveCount: number): number {
  return Math.max(WAVE_COLUMN_MIN, String(waveCount).length + WAVE_LABEL_FRAME)
}

function geometry(width: number, waveCount: number): Geometry {
  let w: number
  if (Number.isFinite(width)) {
    w = Math.max(1, Math.floor(width))
  } else {
    w = 1
  }
  const minColumn = minimumWaveColumn(waveCount)
  const chart = waveCount > 0 && w >= LABEL_COLUMN_MIN + LABEL_GUTTER + waveCount * minColumn
  if (!chart) {
    return { width: w, chart, labelWidth: COMPACT_LABEL_LIMIT, waveColumnWidth: 0 }
  }
  const waveColumnWidth = Math.min(
    Math.max(WAVE_COLUMN_MAX, minColumn),
    Math.max(minColumn, Math.floor((w - LABEL_COLUMN_MIN - LABEL_GUTTER) / waveCount)),
  )
  return {
    width: w,
    chart,
    labelWidth: w - LABEL_GUTTER - waveCount * waveColumnWidth,
    waveColumnWidth,
  }
}

/**
 * Display strings for one occurrence. A charted row pads its label to the label
 * column so the bar starts at its absolute column. An unresolved row in chart
 * mode has no bar, so its unpadded label is cut to the columns its reason
 * prefix and state suffix leave, keeping the whole line within the view width.
 * That cut never goes below the chart's minimum label column, the readability
 * floor charted rows also keep: when the prefix and suffix alone leave less, the
 * line wraps rather than erasing the task's identity.
 */
function displayRow<T extends WaveTask>(node: Node<T>, layout: Geometry): WaveRow<T> {
  const { task, wave } = node
  let stage: string
  if (task.stage === undefined) {
    stage = ""
  } else {
    stage = ` (${task.stage})`
  }
  const full = `${taskTitleLabel(task)}${stage}`
  const reasons = UNRESOLVED_REASONS.filter((reason) => node.reasons.has(reason))
  let prefix: string
  if (wave === undefined) {
    prefix = `! ${reasons.join(", ")}`
  } else {
    prefix = `W${wave + 1}`
  }
  const head = `${prefix}${LINE_SEPARATOR}`
  const tail = ` [${taskStateLabel(task)}]`
  const charted = layout.chart && wave !== undefined
  let label: string
  if (charted) {
    label = padLabel(truncateLabel(full, layout.labelWidth), layout.labelWidth)
  } else if (layout.chart) {
    const budget = layout.width - displayWidth(head) - displayWidth(tail)
    label = truncateLabel(full, Math.max(LABEL_COLUMN_MIN, budget))
  } else {
    label = truncateLabel(full, layout.labelWidth)
  }
  let barOffset: number
  if (charted) {
    barOffset = layout.labelWidth + LABEL_GUTTER + wave * layout.waveColumnWidth
  } else {
    barOffset = 0
  }
  let glyphs: string
  if (charted) {
    glyphs = WAVE_STATUS_GLYPHS[task.status].repeat(layout.waveColumnWidth)
  } else {
    glyphs = ""
  }
  return { task, wave, reasons, label, barOffset, glyphs, line: `${head}${label}${tail}` }
}

/** Resolve every input occurrence, then lay out logical waves without I/O or mutation. */
function layoutTaskWaves<T extends WaveTask>(tasks: readonly T[], width: number): TaskWaveView<T> {
  const nodes = indexNodes(tasks)
  const waveCount = resolveNodes(nodes)
  const layout = geometry(width, waveCount)
  const waves: WaveRow<T>[][] = Array.from({ length: waveCount }, () => [])
  const unresolved: WaveRow<T>[] = []
  for (const node of nodes) {
    const row = displayRow(node, layout)
    if (row.wave === undefined) {
      unresolved.push(row)
    } else {
      waves[row.wave]?.push(row)
    }
  }
  const columns = waves.map((_, index) => `W${index + 1}`.padEnd(layout.waveColumnWidth))
  let choice: "chart" | "compact"
  if (layout.chart) {
    choice = "chart"
  } else {
    choice = "compact"
  }
  let choice2: string
  if (layout.chart) {
    choice2 = " ".repeat(layout.labelWidth + LABEL_GUTTER) + columns.join("")
  } else {
    choice2 = ""
  }
  return {
    mode: choice,
    header: choice2,
    waves,
    unresolved,
  }
}

/** Resolve the complete plan once, then partition existing rows without mutation or I/O. */
function timelineView<T extends WaveTask>(tasks: readonly T[], width: number): TimelineView<T> {
  const view = layoutTaskWaves(tasks, width)
  const named = new Map<string, TimelineGroup<T>>()
  const fallback: TimelineGroup<T> = {
    key: JSON.stringify({ ungrouped: true }),
    label: TIMELINE_UNGROUPED_LABEL,
    rows: [],
  }
  for (const row of [...view.waves.flat(), ...view.unresolved]) {
    const raw = row.task.workstream
    if (raw === undefined || raw.trim() === "") {
      fallback.rows.push(row)
    } else {
      let group = named.get(raw)
      if (!group) {
        group = {
          key: JSON.stringify({ workstream: raw }),
          label: truncateLabel(raw, COMPACT_LABEL_LIMIT),
          rows: [],
        }
        named.set(raw, group)
      }
      group.rows.push(row)
    }
  }
  const groups = [...named.keys()].toSorted(compareCodeUnits).flatMap((raw) => {
    const group = named.get(raw)
    if (group) {
      return [group]
    }
    return []
  })
  if (fallback.rows.length > 0) {
    groups.push(fallback)
  }
  let choice3: "" | "Timeline — logical order, not elapsed time"
  if (tasks.length > 0) {
    choice3 = TIMELINE_SUBTITLE
  } else {
    choice3 = ""
  }
  return {
    mode: view.mode,
    subtitle: choice3,
    header: view.header,
    grouped: named.size > 0,
    groups,
  }
}

export { layoutTaskWaves, TIMELINE_UNGROUPED_LABEL, timelineView, WAVE_STATUS_GLYPHS }
