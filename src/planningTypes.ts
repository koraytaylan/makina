import type { PlanningPool } from "./planningPool.ts"
import type { SessionApi } from "./sessions.ts"
import type { FactoryConfig } from "./types.ts"

/** Agreed scope and dependency names for one plan in a planning batch. */
export interface PlanBrief {
  slug: string
  objective: string
  dependsOn: string[]
}

/** Host-owned durable branch record; readiness is bound to an exact reviewed commit. */
export interface PlanningRecord {
  branch: string
  /** Checkout that authored the batch; it may be a linked worktree that no longer exists. */
  root: string
  /**
   * Identity shared by every checkout of the repository, which keys where records
   * live; absent on records saved before that, whose `root` was their key.
   */
  repository?: string
  directory: string
  baseBranch: string
  baseOid: string
  plans: PlanBrief[]
  readyOid?: string
  approvedOid?: string
}

/** Prompt attachments carried from the invoking chat into planning role prompts. */
export type PlanningAttachments = Pick<
  Parameters<SessionApi["prompt"]>[0],
  "files" | "skills" | "agents"
>

/** Live workflow state, kept separate from the durable review/approval record. */
export interface PlanningRun {
  attachments?: PlanningAttachments
  repositoryKey: string
  record: PlanningRecord
  config: FactoryConfig
  /** Pinned planning role models: each override, else the invoking chat's selection. */
  models: Record<"architect" | "reviewer", string>
  pool: PlanningPool
  /** Packet paths successfully authored and committed through this run's nested workers. */
  packetFiles: Set<string>
  controller: AbortController
  operation?: Promise<unknown>
  /** Completed discovery outcome; retries in this invocation return it without model spend. */
  discovery?: unknown
}
