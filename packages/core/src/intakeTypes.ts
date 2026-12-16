/** What one intake step is given and what it comes to. */
import type { IntakeRetry } from "./intakeRecordShape.ts"
import type { ItemReadingOutcome, ItemReadingRequest } from "./itemReadingTypes.ts"
import type { FactoryConfig } from "./types.ts"
import type { WorkItem, WorkSource } from "./workSource.ts"

/** What one intake step works with; `config.source` names the tracker `source` reaches. */
interface IntakeInputs {
  readonly root: string
  readonly config: FactoryConfig
  readonly source: WorkSource
  /** Starts the reading of an item in a conversation: `Planning.readItem`, bound by the caller. */
  readonly read: (request: ItemReadingRequest) => Promise<ItemReadingOutcome>
  /** The conversation the reading runs in and the notices reach. */
  readonly sessionId: string
  readonly log: (message: string) => void
  /** One line to the invoking conversation per step a person would want to see. */
  readonly notice: (text: string) => Promise<void>
  readonly signal: AbortSignal
  /** The key of the one item to work on: no other item is taken, continued or closed. */
  readonly only?: string
  /** Skip over already-approved items that wait on human/external completion to pick the next item (for continuous watch). */
  readonly skipInProgress?: boolean
  /** Place due retries before or after other work. A person naming an item may retry it immediately. */
  readonly retryClose?: "first" | "last" | "now"
}

/**
 * What one step did; `planned` is an item read and approved. An item taken from a record rather
 * than from the tracker carries the record's key, title and URL and an empty body. `cause` on
 * `awaiting-approval` is why an approval in code was refused; on `in-progress`, why closing the
 * finished item on the tracker failed.
 */
type IntakeStep =
  | { readonly kind: "idle" }
  | { readonly kind: "scanning"; readonly page: number }
  | { readonly kind: "deferred"; readonly item: WorkItem; readonly retry: IntakeRetry }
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
  | {
      readonly kind: "closed"
      readonly warning?: string
      readonly item: WorkItem
      readonly plans: readonly string[]
    }
  | {
      readonly kind: "completed"
      readonly warning?: string
      readonly item: WorkItem
      readonly plans: readonly string[]
    }
  | {
      readonly kind: "in-progress"
      readonly item: WorkItem
      readonly plans: readonly string[]
      readonly cause?: string
    }

export type { IntakeInputs, IntakeStep }
