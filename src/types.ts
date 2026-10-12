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

export interface Plan {
  /** Absolute plan directory path. */
  dir: string
  /** Repository-relative plan path, e.g. `docs/plans/0001-add-math-module`. */
  relPath: string
  /** `0001-add-math-module`. */
  slug: string
  scope: string
  architecture: string
  tasks: Task[]
}

export interface Gate {
  name: string
  command: string
}

export interface FactoryModels {
  /** Model for develop and conflict-resolution sessions, `provider/model`. */
  developer?: string
  /** Model for packet review sessions and the reviewer edit pass. */
  reviewer?: string
  /** Model for the integration review and the integration fix pass. */
  architect?: string
  /** Model for the /makina-plan authoring session. */
  author?: string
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
