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

export type {
  TaskWaveView,
  TimelineGroup,
  TimelineView,
  UnresolvedReason,
  WaveRow,
  WaveStatus,
  WaveTask,
}
export { UNRESOLVED_REASONS }
