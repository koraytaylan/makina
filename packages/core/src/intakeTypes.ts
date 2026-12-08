/** What one intake step is given and what it comes to. */
import type { DirectPlanningRequest } from "./planningDirect.ts"
import type { DirectPlanningOutcome } from "./planningDirectEnding.ts"
import type { FactoryConfig } from "./types.ts"
import type { WorkItem, WorkSource } from "./workSource.ts"

/** What one intake step works with; `config.source` names the tracker `source` reaches. */
interface IntakeInputs {
  readonly root: string
  readonly config: FactoryConfig
  readonly source: WorkSource
  /** Starts host-driven planning in a conversation: `Planning.planDirectly`, bound by the caller. */
  readonly plan: (request: DirectPlanningRequest) => Promise<DirectPlanningOutcome>
  /** The conversation the planning runs in and the notices reach. */
  readonly sessionId: string
  readonly log: (message: string) => void
  /** One line to the invoking conversation per step a person would want to see. */
  readonly notice: (text: string) => Promise<void>
  readonly signal: AbortSignal
  /** The key of the one item to work on: no other item is taken, continued or closed. */
  readonly only?: string
}

/**
 * What one step did. An item taken from a record rather than from the tracker carries the record's
 * key, title and URL and an empty body. `cause` on `awaiting-approval` is why an approval in code
 * was refused; on `in-progress`, why closing the finished item on the tracker failed.
 */
type IntakeStep =
  | { readonly kind: "idle" }
  | {
      readonly kind: "planned"
      readonly item: WorkItem
      readonly branch: string
      readonly plans: readonly string[]
    }
  | {
      readonly kind: "awaiting-approval"
      readonly item: WorkItem
      readonly branch: string
      readonly cause?: string
    }
  | { readonly kind: "blocked"; readonly item: WorkItem; readonly cause: string }
  | { readonly kind: "closed"; readonly item: WorkItem; readonly plans: readonly string[] }
  | {
      readonly kind: "in-progress"
      readonly item: WorkItem
      readonly plans: readonly string[]
      readonly cause?: string
    }

export type { IntakeInputs, IntakeStep }
