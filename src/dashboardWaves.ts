import { taskStateLabel, taskTitleLabel } from "./dashboardTaskStatus.ts"
import { IN_PROGRESS_KEY, IN_REVIEW_KEY } from "./externalKeys.ts"
import type { TokenTotals } from "./tokenUsage.ts"
import type { TaskStatus } from "./types.ts"

/** Canonical task statuses plus the loader's visible fallback for malformed status. */
type WaveStatus = TaskStatus | "unknown"

/** Stable public ordering for all co-occurring unresolved reason codes. */
const UNRESOLVED_REASONS = [
  "duplicate-id",
  "unknown-dependency",
  "ambiguous-dependency",
  "cycle",
  "upstream-unresolved",
] as const

/** A reason a row cannot be assigned a logical dependency wave. */
type UnresolvedReason = (typeof UNRESOLVED_REASONS)[number]

/** Distinct monochrome glyphs; status never influences dependency ordering. */
const WAVE_STATUS_GLYPHS: Record<WaveStatus, string> = {
  todo: "░",
  [IN_PROGRESS_KEY]: "▓",
  [IN_REVIEW_KEY]: "▒",
  done: "█",
  failed: "×",
  unknown: "?",
}

/** Structural display input, independent of the dashboard loader. */
interface WaveTask {
  /** Opaque identifier, including empty strings and duplicate occurrences. */
  id: string
  /** Human-readable task title. */
  title: string
  /** Already-normalized display status. */
  status: WaveStatus
  /** Optional display suffix; an empty but present stage is retained. */
  stage?: string
  /** Wall-clock time spent on the task so far, when the run recorded when it started. */
  elapsedMs?: number
  /** Tokens the task's role sessions have spent, once any turn reported usage. */
  tokens?: TokenTotals
  /** Opaque prerequisite identifiers; repeated strings denote the same edge. */
  dependsOn: string[]
  /** Verbatim optional presentation metadata; absent or trim-blank values use the fallback group. */
  workstream?: string
  /** Present (true) only for a legacy gated packet, which is labeled but never run or counted. */
  gated?: boolean
}

/** One input occurrence with complete mode-specific display strings. */
interface WaveRow<T extends WaveTask = WaveTask> {
  /** Exact input object, never a copy or a duplicate-id replacement. */
  task: T
  /** Zero-based longest-chain depth, present exactly when reasons is empty. */
  wave?: number
  /** Unique blocking reasons in UNRESOLVED_REASONS order. */
  reasons: UnresolvedReason[]
  /** Truncated label, padded to the label column only for charted rows. */
  label: string
  /** Display column where the chart glyph run starts; 0 for rows without a bar. */
  barOffset: number
  /** The chart glyph run alone, without alignment spaces; empty for rows without a bar. */
  glyphs: string
  /** Complete textual fallback, available for every row in either mode. */
  line: string
}

/** Ready-to-render dependency grouping and width-dependent presentation. */
interface TaskWaveView<T extends WaveTask = WaveTask> {
  /** Chart only when at least one wave and all minimum columns fit. */
  mode: "chart" | "compact"
  /** Aligned W1..Wn labels including trailing column spaces, or empty. */
  header: string
  /** Increasing depths, preserving input order within each wave. */
  waves: WaveRow<T>[][]
  /** All blocked occurrences in original input order. */
  unresolved: WaveRow<T>[]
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
const REASON_LABEL_LIMIT = 80
const ELLIPSIS = "…"
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

const TIMELINE_SUBTITLE = "Timeline — logical order, not elapsed time"
/** Heading of the fallback group holding tasks that declare no workstream. */
const TIMELINE_UNGROUPED_LABEL = "No workstream"

/** One presentation partition of the whole-plan resolved rows. */
interface TimelineGroup<T extends WaveTask = WaveTask> {
  /** Collision-free per-plan collapse-state identity; never displayed. */
  key: string
  /** Truncated heading; exactly "No workstream" for the fallback group. */
  label: string
  /** Waves ascending in input order within each wave, then unresolved rows in input order. */
  rows: WaveRow<T>[]
}

/** Stateless workstream presentation of a complete plan's dependency layout. */
interface TimelineView<T extends WaveTask = WaveTask> {
  /** Whole-plan geometry mode, identical to layoutTaskWaves at the same width. */
  mode: "chart" | "compact"
  /** Timeline logical-order explanation for nonempty input, otherwise empty. */
  subtitle: string
  /** Whole-plan aligned W1..Wn header; empty in compact mode. */
  header: string
  /** True exactly when at least one task has a named workstream. */
  grouped: boolean
  /** Deterministic full partition; empty for empty input, one fallback if no workstream is named. */
  groups: TimelineGroup<T>[]
}

interface Node<T extends WaveTask = WaveTask> {
  task: T
  reasons: Set<UnresolvedReason>
  dependencies: Node<T>[]
  dependents: Node<T>[]
  wave?: number
}

function indexNodes<T extends WaveTask>(tasks: readonly T[]): Node<T>[] {
  const nodes = tasks.map(
    (task): Node<T> => ({ task, reasons: new Set(), dependencies: [], dependents: [] }),
  )
  const byId = new Map<string, Node<T>[]>()
  for (const node of nodes) {
    const occurrences = byId.get(node.task.id) ?? []
    occurrences.push(node)
    byId.set(node.task.id, occurrences)
  }
  for (const node of nodes) {
    if ((byId.get(node.task.id)?.length ?? 0) > 1) {
      node.reasons.add("duplicate-id")
    }
    connectDependencies(node, byId)
  }
  return nodes
}

function connectDependencies<T extends WaveTask>(
  node: Node<T>,
  byId: Map<string, Node<T>[]>,
): void {
  for (const id of new Set(node.task.dependsOn)) {
    const targets = byId.get(id) ?? []
    if (targets.length === 0) {
      node.reasons.add("unknown-dependency")
    } else if (targets.length > 1) {
      node.reasons.add("ambiguous-dependency")
    } else {
      const [target] = targets
      if (target) {
        node.dependencies.push(target)
        target.dependents.push(node)
      }
    }
  }
}

interface Frame {
  node: Node
  next: number
}

interface Traversal {
  indices: Map<Node, number>
  low: Map<Node, number>
  inProgress: Set<Node>
  component: Node[]
  finished: Node[]
}

function enterNode(node: Node, state: Traversal): void {
  const index = state.indices.size
  state.indices.set(node, index)
  state.low.set(node, index)
  state.inProgress.add(node)
  state.component.push(node)
}

function finishNode(node: Node, state: Traversal): void {
  state.finished.push(node)
  if (state.low.get(node) !== state.indices.get(node)) {
    return
  }
  const members: Node[] = []
  let member: Node | undefined
  do {
    member = state.component.pop()
    if (member) {
      state.inProgress.delete(member)
      members.push(member)
    }
  } while (member && member !== node)
  if (members.length > 1 || node.dependencies.includes(node)) {
    for (const cyclic of members) {
      cyclic.reasons.add("cycle")
    }
  }
}

function finishFrame(stack: Frame[], node: Node, state: Traversal): void {
  finishNode(node, state)
  stack.pop()
  const parent = stack.at(-1)?.node
  if (parent) {
    state.low.set(parent, Math.min(state.low.get(parent) ?? 0, state.low.get(node) ?? 0))
  }
}

function visitChain(root: Node, state: Traversal): void {
  const stack: Frame[] = [{ node: root, next: 0 }]
  enterNode(root, state)
  while (stack.length > 0) {
    const frame = stack.at(-1)
    if (!frame) {
      break
    }
    const dependency = frame.node.dependencies[frame.next]
    frame.next += 1
    if (!dependency) {
      finishFrame(stack, frame.node, state)
    } else if (!state.indices.has(dependency)) {
      enterNode(dependency, state)
      stack.push({ node: dependency, next: 0 })
    } else if (state.inProgress.has(dependency)) {
      state.low.set(
        frame.node,
        Math.min(state.low.get(frame.node) ?? 0, state.indices.get(dependency) ?? 0),
      )
    }
  }
}

function propagateBlocked(nodes: Node[]): void {
  const blocked = nodes.filter((node) => node.reasons.size > 0)
  const queued = new Set(blocked)
  for (const node of blocked) {
    for (const dependent of node.dependents) {
      dependent.reasons.add("upstream-unresolved")
      if (!queued.has(dependent)) {
        queued.add(dependent)
        blocked.push(dependent)
      }
    }
  }
}

function assignWaves(finished: Node[]): number {
  let waveCount = 0
  for (const node of finished) {
    if (node.reasons.size === 0) {
      let wave = 0
      for (const dependency of node.dependencies) {
        wave = Math.max(wave, (dependency.wave ?? 0) + 1)
      }
      node.wave = wave
      waveCount = Math.max(waveCount, wave + 1)
    }
  }
  return waveCount
}

function resolveNodes(nodes: Node[]): number {
  const state: Traversal = {
    indices: new Map(),
    low: new Map(),
    inProgress: new Set(),
    component: [],
    finished: [],
  }
  // Iterative Tarjan traversal finds entire overlapping cycles without a call-stack limit.
  for (const node of nodes) {
    if (!state.indices.has(node)) {
      visitChain(node, state)
    }
  }
  // Propagate only after cycle discovery is complete, never from partial DFS results.
  propagateBlocked(nodes)
  return assignWaves(state.finished)
}

/** Terminal display columns of `value`: wide (CJK, emoji) graphemes count two, combining marks zero. */
function displayWidth(value: string): number {
  return Bun.stringWidth(value)
}

const ELLIPSIS_WIDTH = displayWidth(ELLIPSIS)

/**
 * Fit `value` into `limit` terminal columns with the sidebar's exact ellipsis
 * policy. Width is measured in display columns and the cut falls on a grapheme
 * boundary, so wide characters never overflow the column and no grapheme is
 * split; a nonpositive limit yields the empty string.
 */
function truncateLabel(value: string, limit: number): string {
  const budget = Math.max(0, Math.floor(limit))
  if (displayWidth(value) <= budget) {
    return value
  }
  if (budget < ELLIPSIS_WIDTH) {
    return ""
  }
  const room = budget - ELLIPSIS_WIDTH
  let kept = ""
  let width = 0
  for (const { segment } of graphemes.segment(value)) {
    const segmentWidth = displayWidth(segment)
    if (width + segmentWidth > room) {
      break
    }
    kept += segment
    width += segmentWidth
  }
  return `${kept}${ELLIPSIS}`
}

/** Right-pad `value` with spaces to exactly `width` display columns (never shortening it). */
function padLabel(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - displayWidth(value)))
}

/**
 * The part of a chart row drawn after its label: alignment spaces measured from
 * the label's actual display width, then the glyph run, so the bar starts at
 * its absolute column whatever characters the label contains.
 */
function chartBarTail(row: Pick<WaveRow, "label" | "barOffset" | "glyphs">): string {
  if (!row.glyphs) {
    return ""
  }
  return " ".repeat(Math.max(0, row.barOffset - displayWidth(row.label))) + row.glyphs
}

/** Shorten a stop or failure cause identically on every TUI surface. */
function truncateReason(reason: string): string {
  return truncateLabel(reason, REASON_LABEL_LIMIT)
}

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
  const groups = [...named.keys()].toSorted().flatMap((raw) => {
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

export type {
  TaskWaveView,
  TimelineGroup,
  TimelineView,
  UnresolvedReason,
  WaveRow,
  WaveStatus,
  WaveTask,
}
export {
  chartBarTail,
  displayWidth,
  layoutTaskWaves,
  TIMELINE_UNGROUPED_LABEL,
  timelineView,
  truncateLabel,
  truncateReason,
  UNRESOLVED_REASONS,
  WAVE_STATUS_GLYPHS,
}
