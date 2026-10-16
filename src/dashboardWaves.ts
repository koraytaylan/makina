import type { TaskStatus } from "./types.ts"

/** Canonical task statuses plus the loader's visible fallback for malformed status. */
export type WaveStatus = TaskStatus | "unknown"

/** Stable public ordering for all co-occurring unresolved reason codes. */
export const UNRESOLVED_REASONS = [
  "duplicate-id",
  "unknown-dependency",
  "ambiguous-dependency",
  "cycle",
  "upstream-unresolved",
] as const

/** A reason a row cannot be assigned a logical dependency wave. */
export type UnresolvedReason = (typeof UNRESOLVED_REASONS)[number]

/** Distinct monochrome glyphs; status never influences dependency ordering. */
export const WAVE_STATUS_GLYPHS: Record<WaveStatus, string> = {
  todo: "░",
  in_progress: "▓",
  in_review: "▒",
  done: "█",
  failed: "×",
  unknown: "?",
}

/** Structural display input, independent of the dashboard loader. */
export interface WaveTask {
  /** Opaque identifier, including empty strings and duplicate occurrences. */
  id: string
  /** Human-readable task title. */
  title: string
  /** Already-normalized display status. */
  status: WaveStatus
  /** Optional display suffix; an empty but present stage is retained. */
  stage?: string
  /** Opaque prerequisite identifiers; repeated strings denote the same edge. */
  dependsOn: string[]
}

/** One input occurrence with complete mode-specific display strings. */
export interface WaveRow {
  /** Exact input object, never a copy or a duplicate-id replacement. */
  task: WaveTask
  /** Zero-based longest-chain depth, present exactly when reasons is empty. */
  wave?: number
  /** Unique blocking reasons in UNRESOLVED_REASONS order. */
  reasons: UnresolvedReason[]
  /** Truncated label, padded only in chart mode. */
  label: string
  /** Absolute chart alignment spaces and glyphs, empty for all other rows. */
  bar: string
  /** Complete textual fallback, available for every row in either mode. */
  line: string
}

/** Ready-to-render dependency grouping and width-dependent presentation. */
export interface TaskWaveView {
  /** Chart only when at least one wave and all minimum columns fit. */
  mode: "chart" | "compact"
  /** Logical-order explanation in chart mode, otherwise empty. */
  subtitle: string
  /** Aligned W1..Wn labels including trailing column spaces, or empty. */
  header: string
  /** Increasing depths, preserving input order within each wave. */
  waves: WaveRow[][]
  /** All blocked occurrences in original input order. */
  unresolved: WaveRow[]
}

const WAVE_COLUMN_MIN = 3
const WAVE_COLUMN_MAX = 6
const LABEL_COLUMN_MIN = 12
const LABEL_GUTTER = 1
const COMPACT_LABEL_LIMIT = 26

interface Node {
  task: WaveTask
  reasons: Set<UnresolvedReason>
  dependencies: Node[]
  dependents: Node[]
  wave?: number
}

function indexNodes(tasks: readonly WaveTask[]): Node[] {
  const nodes = tasks.map((task): Node => {
    return { task, reasons: new Set(), dependencies: [], dependents: [] }
  })
  const byId = new Map<string, Node[]>()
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

function connectDependencies(node: Node, byId: Map<string, Node[]>): void {
  for (const id of new Set(node.task.dependsOn)) {
    const targets = byId.get(id) ?? []
    if (targets.length === 0) {
      node.reasons.add("unknown-dependency")
    } else if (targets.length > 1) {
      node.reasons.add("ambiguous-dependency")
    } else {
      const target = targets[0]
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
  for (let index = 0; index < blocked.length; index += 1) {
    for (const dependent of blocked[index]?.dependents ?? []) {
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
    if (node.reasons.size > 0) {
      continue
    }
    let wave = 0
    for (const dependency of node.dependencies) {
      wave = Math.max(wave, (dependency.wave ?? 0) + 1)
    }
    node.wave = wave
    waveCount = Math.max(waveCount, wave + 1)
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

/** Truncate by Unicode code points with the sidebar's exact ellipsis policy. */
export function truncateLabel(value: string, limit: number): string {
  const chars = [...value]
  return chars.length <= limit ? value : `${chars.slice(0, limit - 1).join("")}…`
}

interface Geometry {
  chart: boolean
  labelWidth: number
  waveColumnWidth: number
}

function geometry(width: number, waveCount: number): Geometry {
  const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1
  const chart = waveCount > 0 && w >= LABEL_COLUMN_MIN + LABEL_GUTTER + waveCount * WAVE_COLUMN_MIN
  if (!chart) {
    return { chart, labelWidth: COMPACT_LABEL_LIMIT, waveColumnWidth: 0 }
  }
  const waveColumnWidth = Math.min(
    WAVE_COLUMN_MAX,
    Math.max(WAVE_COLUMN_MIN, Math.floor((w - LABEL_COLUMN_MIN - LABEL_GUTTER) / waveCount)),
  )
  return { chart, labelWidth: w - LABEL_GUTTER - waveCount * waveColumnWidth, waveColumnWidth }
}

function displayRow(node: Node, layout: Geometry): WaveRow {
  const { task, wave } = node
  const stage = task.stage === undefined ? "" : ` (${task.stage})`
  const raw = truncateLabel(`${task.id}: ${task.title}${stage}`, layout.labelWidth)
  const label = layout.chart ? raw.padEnd(layout.labelWidth) : raw
  const reasons = UNRESOLVED_REASONS.filter((reason) => node.reasons.has(reason))
  const prefix = wave === undefined ? `! ${reasons.join(", ")}` : `W${wave + 1}`
  const bar =
    layout.chart && wave !== undefined
      ? " ".repeat(layout.labelWidth + LABEL_GUTTER + wave * layout.waveColumnWidth) +
        WAVE_STATUS_GLYPHS[task.status].repeat(layout.waveColumnWidth)
      : ""
  return { task, wave, reasons, label, bar, line: `${prefix} · ${label} [${task.status}]` }
}

/** Resolve every input occurrence, then lay out logical waves without I/O or mutation. */
export function layoutTaskWaves(tasks: readonly WaveTask[], width: number): TaskWaveView {
  const nodes = indexNodes(tasks)
  const waveCount = resolveNodes(nodes)
  const layout = geometry(width, waveCount)
  const waves: WaveRow[][] = Array.from({ length: waveCount }, () => [])
  const unresolved: WaveRow[] = []
  for (const node of nodes) {
    const row = displayRow(node, layout)
    if (row.wave === undefined) {
      unresolved.push(row)
    } else {
      waves[row.wave]?.push(row)
    }
  }
  const columns = waves.map((_, index) => `W${index + 1}`.padEnd(layout.waveColumnWidth))
  return {
    mode: layout.chart ? "chart" : "compact",
    subtitle: layout.chart ? "Dependency waves — logical order, not elapsed time" : "",
    header: layout.chart ? " ".repeat(layout.labelWidth + LABEL_GUTTER) + columns.join("") : "",
    waves,
    unresolved,
  }
}
