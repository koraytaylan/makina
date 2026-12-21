import type { PlanningCardPort } from "./planningCard.ts"
import type { PlanningPool } from "./planningPool.ts"
import type { PromptAttachments } from "./sessions.ts"
import type { TokenTotals } from "./tokenUsage.ts"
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
  /**
   * What stopped authoring: each plan's last findings, set when a plan spent its review budget
   * and cleared once a repair marks the batch reviewed, so the repair knows its work.
   */
  unresolved?: string
}

/** Live workflow state, kept separate from the durable review/approval record. */
export interface PlanningRun {
  attachments?: PromptAttachments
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
  /** The card of a planning, which every role session of the run reports its row to. */
  card?: PlanningCardPort
  /** Receives reported token usage from planning role turns when supplied by the host. */
  readonly onUsage?: (tokens: TokenTotals) => void
  /**
   * The run opened its card itself, as a model-led planning does on its first operation, so the
   * run's end is the card's. A host-driven planning's caller opens its card and ends it after its report.
   */
  ownsCard?: true
}
