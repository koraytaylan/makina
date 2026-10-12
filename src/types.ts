/** Shared types for the Makina factory. */

export type TaskKind = "task" | "chore"

export type TaskStatus =
  | "todo"
  | "in_progress"
  | "in_review"
  | "done"
  | "failed"

export interface Task {
  /** Filename stem, e.g. `0101-add-add-function`. */
  file: string
  /** Frontmatter id, e.g. `add-add-function`. */
  id: string
  title: string
  workstream: string
  kind: TaskKind
  dependsOn: string[]
  gated: boolean
  touches: string[]
  status: TaskStatus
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

export interface Plan {
  /** Absolute plan directory path. */
  dir: string
  /** Repository-relative plan path, e.g. `docs/plans/0001-add-math-module`. */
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

export interface FactoryConfig {
  baseBranch: string
  landStrategy: "squash" | "merge"
  concurrency: number
  taskGrain: "intern" | "standard" | "coarse"
  gateIterations: number
  reviewerIterations: number
  agentRetries: number
  agentRetryBackoffMs: number
  planCriticIterations: number
  integrationReviewIterations: number
  gates: Gate[]
  models: FactoryModels
}

/** Volatile run state under `.makina/factory/<slug>/state.json` (gitignored). */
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

export interface Checkpoint {
  slug: string
  planDir: string
  baseBranch: string
  base: string
  phase: "registered" | "running" | "stopping" | "stopped" | "integrating" | "landed" | "failed"
  planBranch: string
  integrationWorktree: string
  startedAt: number
  updatedAt: number
  /** Session that launched /makina-implement; reused by dashboard resume. */
  invokingSessionID?: string
  tasks: Record<string, TaskCheckpoint>
}

export type Severity = "blocker" | "major" | "minor"

export interface Finding {
  title: string
  severity?: Severity
  file?: string
  note?: string
  fix?: string
}

export interface Verdict {
  verdict: "ACCEPT" | "REJECT"
  findings: Finding[]
}
