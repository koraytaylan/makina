/**
 * The port intake reads a tracker item through: what a reading is given and what it comes to. An
 * item is read, never planned: the item is one plan, each of its open sub-items one task of it,
 * and a reader adds only what the item's own text does not say.
 */
import type { WorkItem, WorkSource } from "./workSource.ts"

/** One check a reader named: the command the host runs under that name. */
interface ReadCheck {
  readonly name: string
  readonly command: string
}

/** Who implements a task: a developer held to its files, or an architect with a shell. */
type ReadRole = "developer" | "architect"

/** What a reader found one task needs beyond the text of its item or sub-item. */
interface TaskReading {
  /** The key of the item or sub-item the task is. */
  readonly key: string
  /** The exact repository files the task changes or creates. */
  readonly touches: readonly string[]
  /** The focused proofs of the task, beside the baseline check every task keeps passing. */
  readonly checks: readonly ReadCheck[]
  /**
   * The keys of the tasks that land first: those the tracker names, those the reader found, and
   * those the host added so that two tasks never change one file at once.
   */
  readonly dependsOn: readonly string[]
  readonly role: ReadRole
  /** What the reader says an implementer needs that the text lacks: a role's words, empty when nothing is missing. */
  readonly notes: string
}

/** What the readers found an item needs before its work starts. */
interface ItemReading {
  /** Every program the checks and the roles run from a shell. */
  readonly toolchains: readonly string[]
  /** The commands that prepare a fresh checkout, in order. */
  readonly setup: readonly ReadCheck[]
  /** A check that passes on the base as it stands, and that every task keeps passing. */
  readonly baseline: ReadCheck
  /** The checks the finished work is judged by, beside the baseline. */
  readonly checks: readonly ReadCheck[]
  /** What the reader says of the item as a whole; a role's words, empty when it adds nothing. */
  readonly notes: string
  /** One reading per task, in the order of the item's open sub-items; one for an item without any. */
  readonly tasks: readonly TaskReading[]
}

/** Where one reading stands, for a log or a progress view. */
type ItemReadingPhase =
  | { readonly phase: "reading-item" }
  | { readonly phase: "reading-parts"; readonly parts: number }
  | { readonly phase: "recording" }
  | { readonly phase: "ready"; readonly branch: string }

/** One reading request; `onPhase(undefined)` means it ended without a ready branch. */
interface ItemReadingRequest {
  /** The conversation the readers run under and the report reaches. */
  readonly sessionId: string
  readonly source: WorkSource["name"]
  /** The item as its source read it whole, with its comments where the source reads them. */
  readonly item: WorkItem
  readonly onPhase: (phase: ItemReadingPhase | undefined) => void
  /** Stops the reading; its readers are interrupted and nothing is recorded. */
  readonly signal: AbortSignal
}

/**
 * How one reading ended. Only `ready` leaves a branch: it holds the item's one plan, `plan`, which
 * the host wrote and validated. `declined` means a reader found the item, or one of its sub-items,
 * cannot be worked as written; `stopped` means its signal aborted, never a failure of the item. A
 * reading that fails or stops leaves no branch behind.
 */
type ItemReadingOutcome =
  | {
      readonly kind: "ready"
      readonly branch: string
      readonly plan: string
      readonly reading: ItemReading
    }
  | { readonly kind: "declined"; readonly cause: string }
  | { readonly kind: "stopped"; readonly cause: string }
  | { readonly kind: "failed"; readonly cause: string }

export type {
  ItemReading,
  ItemReadingOutcome,
  ItemReadingPhase,
  ItemReadingRequest,
  ReadCheck,
  ReadRole,
  TaskReading,
}
