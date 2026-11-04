/** Shared types for the Makina factory. */

import type {
  INVOKING_SESSION_ID_KEY,
  ORCHESTRATOR_SESSION_ID_KEY,
  REVIEWER_SESSION_ID_KEY,
} from "./externalKeys.ts"
import type { TokenTotals } from "./tokenUsage.ts"

type TaskKind = (typeof TASK_KINDS)[number]

type ImplementationRole = (typeof IMPLEMENTATION_ROLES)[number]

/** Latest implementation context, retained across verification and checkpoint resumes. */
interface TaskImplementation {
  role: ImplementationRole
  instructions: string
  report: string
}

/** Every task packet kind; the single source for {@link TaskKind}. */
export const TASK_KINDS = ["task", "chore"] as const

/** Whether a frontmatter value is one of the {@link TASK_KINDS}. */
export function isTaskKind(value: unknown): value is TaskKind {
  return (TASK_KINDS as readonly unknown[]).includes(value)
}

/** Every task packet status, in lifecycle order; the single source for {@link TaskStatus}. */
export const TASK_STATUSES = ["todo", "in_progress", "in_review", "done", "failed"] as const

export type TaskStatus = (typeof TASK_STATUSES)[number]

/** How the model reaches plugin tools: the Code Mode wrapper, or a direct MCP call. */
export type ToolCalling = "code-mode" | "direct"

/** Every role that may own a task's implementation; the single source for {@link ImplementationRole}. */
export const IMPLEMENTATION_ROLES = ["developer", "architect"] as const

/** Whether a frontmatter value is one of the {@link IMPLEMENTATION_ROLES}. */
export function isImplementationRole(value: unknown): value is ImplementationRole {
  return (IMPLEMENTATION_ROLES as readonly unknown[]).includes(value)
}

/** Validated task packet whose execution status and landing revision are host-owned. */
export interface Task {
  /** Filename stem, e.g. `0101-add-add-function`. */
  file: string
  /** Frontmatter id, e.g. `add-add-function`. */
  id: string
  title: string
  workstream: string
  kind: TaskKind
  /** Implementation owner selected in the approved packet; omitted means developer. */
  role?: ImplementationRole
  /** Task IDs that must be done before this task can run. */
  dependsOn: string[]
  /**
   * Legacy field: excludes this task from automatic execution. Only older
   * approved records may set it; `gatedTaskIssue` rejects gated tasks in newly
   * authored plans.
   */
  gated: boolean
  /** Repository-relative mutation hints, not an edit permission boundary. */
  touches: string[]
  status: TaskStatus
  /** Task landing commit OID; empty until the host lands the task. */
  mergedAs: string
  /** Body text below the frontmatter. */
  body: string
  /** The single falsifiable Done when line, without the bullet. */
  doneWhen: string
  /** Lightweight commands approved with this packet and executed only by the host. */
  checks?: Gate[]
  /** Host-owned preparation rerun in this checkout before any named task proof. */
  setupChecks?: Gate[]
}

/** Every plan status; the single source for {@link PlanStatus}. */
export const PLAN_STATUSES = ["todo", "in_progress", "completed", "failed"] as const

/**
 * Plan-level status carried by the plan's frontmatter in `PLAN.md` / mirrored
 * in the plan's `STATUS.md` and the `docs/plans/STATUS.md` roll-up row. Only
 * `completed` lets a dependent plan start; the factory writes it at landing.
 */
export type PlanStatus = (typeof PLAN_STATUSES)[number]

/** Approved scope, architecture, and task graph consumed by the factory. */
export interface Plan {
  /** Absolute plan directory path. */
  dir: string
  /** Initially the input directory; callers set it repository-relative before execution. */
  relPath: string
  /** `0001-add-math-module`. */
  slug: string
  /** Plan-level dependencies: sibling plan slugs this plan cannot start before. */
  dependsOn: string[]
  /** Plan-level status from `PLAN.md` frontmatter. */
  status: PlanStatus
  scope: string
  architecture: string
  tasks: Task[]
  /** Full/group checks approved with PLAN.md, deferred to integration. */
  checks?: Gate[]
  /** Baseline-only feasibility proofs, executable before product implementation exists. */
  preflightChecks?: Gate[]
  /** Preparation for combined-tree integration proofs. */
  setupChecks?: Gate[]
  /** Fresh-checkout execution witnesses covering every pending task's role and setup route. */
  executionChecks?: ExecutionCheck[]
  /**
   * Programs the run's roles may run from their sandboxed shell (`cargo`, `git`, ...), discovered
   * while authoring; absent on a plan approved before toolchains were declared.
   */
  toolchains?: string[]
}

/** Approval-bound witness, never product acceptance: fixtures model prerequisites in a fresh checkout. */
export interface ExecutionCheck extends Gate {
  tasks: string[]
  role: ImplementationRole
  /** Required authoring operations, audited against packet steps; host fixture seeding is not worker authority. */
  operations?: Array<"edit" | "copy" | "shell">
  fixtures?: Array<{ source: string; target: string }>
  /** Explicit shell steps are allowed only for architect-owned witnesses/tasks. */
  actions?: Gate[]
  /** Source-specific feasibility proofs, not future task or full-product acceptance gates. */
  constraints?: ExecutionConstraint[]
}

/** One task's (or $integration's) independently reviewed constraint and its real source closure. */
export interface ExecutionConstraint {
  task: string
  name: string
  sources: string[]
  checks: Gate[]
}

/** Named shell proof run in the task or integration worktree; zero exit means success. */
export interface Gate {
  name: string
  command: string
  /** Unscoped legacy gates run at integration only; task gates must be explicitly lightweight. */
  scope?: "task" | "integration"
  /** Complete repo-relative input globs; enables content-addressed reuse when supplied. */
  inputs?: string[]
  /** Execution deadline in milliseconds; absent uses the host default. */
  timeoutMs?: number
  /** Host-resolved preparation, not a directly authorable/configurable gate field. */
  setup?: Gate[]
}

/**
 * One host tool-permission rule for a created session: `effect` applies to
 * `action` (a tool name or `*`) on resources matching the `resource` pattern.
 */
export interface PermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny"
}

/**
 * Per-role subagent models from `.makina/factory.toml [models]`. Each host's grammar
 * (`provider/model[#variant]` on the Code Mode host, `model#effort` on the direct host) is checked where the
 * reference is used, never here. Unset roles inherit the invoking session's selected model, but
 * still execute in isolated child sessions.
 */
export interface FactoryModels {
  /** Task orchestrator subagents; defaults to the invoking session's model. */
  orchestrator?: string
  /** Developer subagents: develop turns, gate feedback, conflict resolution. */
  developer?: string
  /** Independent, read-only reviewer subagents. */
  reviewer?: string
  /** Task consultations and takeover, integration review, and integration fix subagents. */
  architect?: string
}

/** Every accepted land strategy, in documentation order, frozen for schemas and validation. */
export const LAND_STRATEGIES = Object.freeze(["squash", "merge"] as const)

/** How an accepted plan branch lands on the base branch. */
export type LandStrategy = (typeof LAND_STRATEGIES)[number]

/** Base branch the factory lands on by default and `/makina-init` prepares. */
export const DEFAULT_BASE_BRANCH = "develop"

/** Validated factory settings with defaults applied and optional role model overrides. */
export interface FactoryConfig {
  baseBranch: string
  landStrategy: LandStrategy
  /** Maximum concurrent task orchestrators; plan-branch landings remain serialized. */
  concurrency: number
  /** Fresh implementation retries; developers transfer to takeover when exhausted, assigned architects retain ownership. */
  developerRetries: number
  /** Gate failures a live implementation session may correct in place before the fresh-retry path. */
  gateCorrections: number
  agentRetries: number
  /** Initial transient retry delay in milliseconds, doubled on each retry. */
  agentRetryBackoffMs: number
  planCriticIterations: number
  integrationReviewIterations: number
  gates: Gate[]
  models: FactoryModels
}

/** Every stage a failed implementation can be recorded at; the single source for `DeveloperFailure["stage"]`. */
export const DEVELOPER_FAILURE_STAGES = ["develop", "gate", "review"] as const

/** One failed implementation's instructions, worker report, and host-verified evidence. */
export interface DeveloperFailure {
  stage: (typeof DEVELOPER_FAILURE_STAGES)[number]
  instructions: string
  report: string
  evidence: string
}

/** Every resumable task stage; the single source for `TaskCheckpoint["stage"]`. */
export const TASK_STAGES = [
  "registered",
  "develop",
  "architect",
  "gate",
  "review",
  "land",
  "done",
  "failed",
] as const

/** Every run checkpoint phase; the single source for `Checkpoint["phase"]`. */
export const CHECKPOINT_PHASES = [
  "registered",
  "running",
  "stopping",
  "stopped",
  "integrating",
  "landed",
  "failed",
] as const

/** Resumable task lifecycle and retry counters within a run's gitignored checkpoint. */
export interface TaskCheckpoint {
  stage: (typeof TASK_STAGES)[number]
  /** Shared implementation-failure count (legacy field name), including assigned architect corrections. */
  developerFailureCount?: number
  developerFailures?: DeveloperFailure[]
  implementation?: TaskImplementation
  /** Once true, no further developer is authorized until an explicit retry of the failed task. */
  architectTakenOver?: boolean
  /** Correction passes a takeover architect spent after failed attempts; reset only by an explicit retry of the failed task. */
  architectCorrections?: number
  /** Plan-amendment escalations this task spent; reset only by an explicit retry of the failed task. */
  amendmentAttempts?: number
  /**
   * Amendments that only added toolchains, refunded from {@link amendmentAttempts} because a missing
   * program is the environment, not the contract; bounded so they cannot repeat without end.
   */
  toolchainAmendments?: number
  /**
   * Task-cumulative, resume-surviving budget of fresh-session restarts used for
   * lost or silent role sessions and coordinators, reset only by an explicit
   * retry of a failed task; it never consumes the developer retry budget.
   */
  transientRetries: number
  /** Gate failures recorded; a diagnostic counter, not a budget. */
  gateAttempts: number
  /**
   * Gate failures returned to the live implementation session for correction
   * in place, bounded by the `gate_corrections` cap; reset only by an explicit
   * retry of the failed task.
   */
  gateCorrections?: number
  /** Last failed gate signature; repeated identical failures stop rather than spend another worker. */
  gateFailureFingerprint?: string
  /** Concise terminal cause relayed to the main chat instead of a generic failure message. */
  failureReason?: string
  /** Review failures recorded; a diagnostic counter, not a budget. */
  reviewAttempts: number
  mergeAttempts: number
  worktree: string
  branch: string
  /** The task commit OID recorded in merged_as at landing. */
  landingOid?: string
  /** Unix time in milliseconds the task first started; kept across resumes and retries. */
  startedAt?: number
  /** Unix time in milliseconds the task last landed or failed; absent while it is live or stopped. */
  finishedAt?: number
  /** Tokens spent by this task's role sessions, cumulative across retries and resumes. */
  tokens?: TokenTotals
  [REVIEWER_SESSION_ID_KEY]?: string
  /** Latest task coordinator; retries create a fresh conversation while retaining prior transcripts. */
  [ORCHESTRATOR_SESSION_ID_KEY]?: string
}

/** Persisted run snapshot used to resume work and drive the dashboard, not a plan record. */
export interface Checkpoint {
  slug: string
  planDir: string
  baseBranch: string
  /** Approved starting revision used to detect unauthorized plan-record changes. */
  base: string
  /**
   * Latest authorized plan-record revision. Absent for a run that has not
   * amended the approved plan; recovery and record repair then use `base`.
   */
  planApproved?: string
  phase: (typeof CHECKPOINT_PHASES)[number]
  planBranch: string
  integrationWorktree: string
  /** Unix time in milliseconds. */
  startedAt: number
  /** Unix time in milliseconds, refreshed when saving a snapshot. */
  updatedAt: number
  /** Session that launched /makina-implement; reused by dashboard resume. */
  [INVOKING_SESSION_ID_KEY]?: string
  /** Why the last run stopped, preserved for the final report and dashboard. */
  stopReason?: string
  /** Last terminal failure detail, preserved for diagnosis outside the chat report. */
  failureReason?: string
  /** Integration review effort persisted across interruptions and resumes. */
  integration?: IntegrationProgress
  /** Tokens spent by integration review, fix and amendment sessions, cumulative across resumes. */
  integrationTokens?: TokenTotals
  /** Whether a plan-wide gate passes on a task's base, keyed by a digest of the base commit and the gate. */
  baselineGates?: Record<string, boolean>
  tasks: Record<string, TaskCheckpoint>
}

/** Review rounds already spent and consecutive rounds without converging findings. */
export interface IntegrationProgress {
  rounds: number
  stalled: number
  /** Best blocking (blocker or major) finding count from a complete review; a later round must reduce it to count as progress. */
  lastFindings?: number
  /** Last review/fix action, so a stop or failure can name what prevented landing. */
  lastDetail?: string
  /** Consecutive rounds restarted because a bound role session disappeared. */
  sessionRecoveries?: number
  /** Head covered by the last complete independent review; later rounds review only the delta. */
  reviewedHead?: string
  /** Findings the current fix pass is resolving; the delta reviewer verifies each one. */
  openFindings?: Finding[]
  /** Consecutive review restarts after a round supplied no valid verdict. */
  reviewRecoveries?: number
  /** Protected-record amendment escalations already spent; one per run avoids loops. */
  amendmentAttempts?: number
  /** A fix committed after a complete review awaits the next complete review's judgment. */
  pendingFix?: boolean
}

/** Every review finding severity, most severe first; the single source for {@link Severity}. */
export const SEVERITIES = ["blocker", "major", "minor"] as const

export type Severity = (typeof SEVERITIES)[number]

/** Severity a reviewer may use for a non-blocking, pre-existing observation; every other severity blocks acceptance. */
export const NON_BLOCKING_SEVERITY: Severity = "minor"

/** Severity assumed for a finding whose reviewer omitted one, matching the verdict contract example. */
export const DEFAULT_FINDING_SEVERITY: Severity = "major"

/** Actionable review defect; optional context describes evidence and how to close it. */
export interface Finding {
  title: string
  severity?: Severity
  file?: string
  note?: string
  fix?: string
  /** The reviewer's flag that closing this finding requires a protected plan-record change. */
  planRecord?: true
}

/** Validated review decision; ACCEPT must carry no findings. */
export interface Verdict {
  verdict: "ACCEPT" | "REJECT"
  findings: Finding[]
}
