/** Shared types for the Makina factory. */

export type TaskKind = "task" | "chore"

export type TaskStatus = "todo" | "in_progress" | "in_review" | "done" | "failed"

/** Validated task packet whose execution status and landing revision are host-owned. */
export interface Task {
  /** Filename stem, e.g. `0101-add-add-function`. */
  file: string
  /** Frontmatter id, e.g. `add-add-function`. */
  id: string
  title: string
  workstream: string
  kind: TaskKind
  /** Task IDs that must be done before this task can run. */
  dependsOn: string[]
  /** Excludes this task from automatic execution. */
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
}

/**
 * Plan-level status carried by the plan's frontmatter in `PLAN.md` / mirrored
 * in the plan's `STATUS.md` and the `docs/plans/STATUS.md` roll-up row. Only
 * `completed` lets a dependent plan start; the factory writes it at landing.
 */
export type PlanStatus = "todo" | "in_progress" | "completed" | "failed"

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
}

/** Named shell proof run in the task or integration worktree; zero exit means success. */
export interface Gate {
  name: string
  command: string
}

/**
 * Per-role subagent models from `.makina/factory.toml [models]`, as
 * `provider/model[#variant]` ids. A role left unset keeps its work turns in
 * the invoking session's conversation.
 */
export interface FactoryModels {
  /**
   * Explicit opt-in for role subagent sessions. A role session runs outside
   * the invoking conversation and spends tokens without in-thread visibility,
   * so any configured role refuses to load until this is `true`. Leave the
   * roles unset to keep every work turn visible in the invoking conversation.
   */
  spawn?: boolean
  /** Developer subagents: develop turns, gate feedback, conflict resolution. */
  developer?: string
  /** Reviewer subagents: review rounds and the reviewer edit pass. */
  reviewer?: string
  /** Integration review and integration fix subagents. */
  architect?: string
}

/** Validated factory settings with defaults applied and explicit opt-in for role sessions. */
export interface FactoryConfig {
  baseBranch: string
  landStrategy: "squash" | "merge"
  /** Maximum task workers; invoking-session turns and landings remain serialized. */
  concurrency: number
  taskGrain: "intern" | "standard" | "coarse"
  gateIterations: number
  reviewerIterations: number
  agentRetries: number
  /** Initial transient retry delay in milliseconds, doubled on each retry. */
  agentRetryBackoffMs: number
  planCriticIterations: number
  integrationReviewIterations: number
  gates: Gate[]
  models: FactoryModels
}

/** Resumable task lifecycle and retry counters within a run's gitignored checkpoint. */
export interface TaskCheckpoint {
  stage: "registered" | "develop" | "gate" | "review" | "land" | "done" | "failed"
  /** Transient (model/network) retries used, not consuming gate/review caps. */
  transientRetries: number
  /** Gate attempts consumed. */
  gateAttempts: number
  /** Review attempts consumed. */
  reviewAttempts: number
  mergeAttempts: number
  worktree: string
  branch: string
  /** The task commit OID recorded in merged_as at landing. */
  landingOid?: string
  reviewerSessionID?: string
}

/** Persisted run snapshot used to resume work and drive the dashboard, not a plan record. */
export interface Checkpoint {
  slug: string
  planDir: string
  baseBranch: string
  /** Approved starting revision used to detect unauthorized plan-record changes. */
  base: string
  phase: "registered" | "running" | "stopping" | "stopped" | "integrating" | "landed" | "failed"
  planBranch: string
  integrationWorktree: string
  /** Unix time in milliseconds. */
  startedAt: number
  /** Unix time in milliseconds, refreshed when saving a snapshot. */
  updatedAt: number
  /** Session that launched /makina-implement; reused by dashboard resume. */
  invokingSessionID?: string
  tasks: Record<string, TaskCheckpoint>
}

export type Severity = "blocker" | "major" | "minor"

/** Actionable review defect; optional context describes evidence and how to close it. */
export interface Finding {
  title: string
  severity?: Severity
  file?: string
  note?: string
  fix?: string
}

/** Validated review decision; ACCEPT must carry no findings. */
export interface Verdict {
  verdict: "ACCEPT" | "REJECT"
  findings: Finding[]
}
