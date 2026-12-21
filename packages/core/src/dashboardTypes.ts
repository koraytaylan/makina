import type { AutomaticRepairStop } from "./checkpointStop.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import type { WaveTask } from "./dashboardWaveTypes.ts"
import type { PlanDependencyState } from "./statusDependencies.ts"
import type { TokenStages, TokenTotals } from "./tokenUsage.ts"

/**
 * Tolerant task display record; unknown status keeps malformed or historical
 * packets visible. The loader guarantees that `dependsOn` holds the raw string
 * dependency entries in source order (missing or non-array metadata becomes
 * []), that `workstream` is present only for string metadata, preserved
 * verbatim including empty or whitespace values, and that `gated` is present
 * (true) only for legacy gated packets, which the factory never runs or counts.
 */
interface DashboardTask extends WaveTask {
  /** Exact plan-relative packet path, including for duplicate or malformed IDs. */
  filePath: string
}

/** Markdown document body paired with its plan-relative path for dashboard selection. */
interface DashboardFile {
  path: string
  /** File text; empty both for an empty file and for one whose read failed (see `unreadable`). */
  content: string
  /** Why the file exists but could not be read, so it is never shown as merely empty. */
  unreadable?: string
}

/**
 * Host run state shared by the dashboard and the footer, derived from lock
 * liveness, the checkpoint phase and the cooperative stop marker. `unverified`
 * means a run lock exists whose owner cannot be determined; like the host's
 * lock acquisition, displays treat it as possibly live (fail closed).
 * `repairing` covers both manual and automatic repairs, and `starting` a start
 * being admitted under its admission lock before its first checkpoint or run lock exists. `review` is a delivered plan whose
 * request awaits its merge: no process holds it, nothing repairs it, and it is not complete.
 */
type RunState =
  | "running"
  | "integrating"
  | "stopping"
  | "stopped"
  | "failed"
  | "repairing"
  | "starting"
  | "landed"
  | "review"
  | "interrupted"
  | "unverified"

/** User-facing run vocabulary; every TUI surface renders a run state through this one table. */
const RUN_STATE_LABELS = {
  running: "running",
  integrating: "running",
  stopping: "stop requested",
  stopped: "stopped",
  failed: "failed",
  repairing: "repairing",
  starting: "starting",
  landed: "complete",
  review: "in review",
  interrupted: "interrupted",
  unverified: "lock unverified",
} as const satisfies Record<RunState, string>

/** A missing checkpoint means "not started" only when the host could verify its absence. */
type RunStateLabel = (typeof RUN_STATE_LABELS)[RunState] | "not started" | "unreadable"

/** Display snapshot combining plan documents, optional checkpoint state, and observed liveness. */
interface DashboardPlan {
  slug: string
  title: string
  status: string
  progress: string
  outcome: string
  scope: string
  tasks: DashboardTask[]
  files: DashboardFile[]
  /** A collapsed dashboard entry whose packets and nested documents are deferred until selection. */
  summaryOnly?: true
  /** True for any proposal that must be approved before it can run. */
  staged: boolean
  /** Pending batch's branch; approval remains an explicit command outside the dashboard. */
  planningBranch?: string
  /** Set while the batch's authoring has no reviewed head yet, so it cannot be approved. */
  planningAuthoring?: true
  /** The planning branch moved after its review, so the batch is unreviewed again. */
  planningChanged?: true
  /** Last modified timestamp (ms) of the batch's planning record file, when present. */
  planningSavedAt?: number
  /**
   * Present (true) only on an entry standing in for unreadable host records (a
   * planning record or a plan directory listing); it is never a proposal or a
   * runnable plan, and `checkpointError` carries the cause.
   */
  invalidRecord?: true
  checkpoint?: Checkpoint
  /** Wall-clock time since the run first started, frozen at its last save once it is no longer live. */
  elapsedMs?: number
  /** Tokens spent by every task and integration role of the run, once any turn reported usage. */
  tokens?: TokenTotals
  /** {@link DashboardPlan.tokens} split by the stage that spent them. */
  tokenStages?: TokenStages
  /**
   * Unreadable host state isolated to this entry: an invalid factory
   * checkpoint, an invalid planning record, or a plan directory listing that
   * failed (several such causes are joined when invalid-record entries merge).
   */
  checkpointError?: string
  /** Why the run lock's owner could not be verified, when execution is "lock unverified". */
  lockError?: string
  manualRepair?: true
  automaticRepairStop?: AutomaticRepairStop
  /**
   * Why some plan documents or directories could not be read, kept apart from
   * `checkpointError` so an unreadable document never relabels the run state.
   */
  readError?: string
  /**
   * Why the plan's `depends_on` keeps it from starting, one line per blocking dependency, exactly
   * as admission refuses it; present only on a published plan with such a dependency.
   */
  dependencyBlockers?: string[]
  /**
   * Where each plan the published plan's `depends_on` names stands, in the order it names them;
   * present exactly when the plan has dependencies. Each state but `complete` carries its line.
   */
  dependencies?: PlanDependencyState[]
  /** Runtime label inferred from locks and checkpoints, independent of document status text. */
  execution: RunStateLabel
}

/** Completion counts for non-gated tasks, combining packet status with checkpoint state. */
interface TaskCompletionCounts {
  completed: number
  total: number
}

/** Run state plus the reason a present lock could not be verified, if any. */
interface ObservedRunState {
  state: RunState
  lockError?: string
  manualRepair?: true
}

export type {
  DashboardFile,
  DashboardPlan,
  DashboardTask,
  ObservedRunState,
  RunState,
  RunStateLabel,
  TaskCompletionCounts,
}
export { RUN_STATE_LABELS }
