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

/**
 * One open sub-item left out of an item's work because its reader found it cannot be worked as
 * written. The rest of the item starts without it, and it stays open on the tracker.
 */
interface LeftOut {
  /** The key of the sub-item. */
  readonly key: string
  /** Why it cannot be worked: a role's words, bounded. */
  readonly reason: string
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
  /**
   * One reading per task that is worked, in the order of the item's open sub-items; one for an item
   * without any. Never empty, and never a task of {@link ItemReading.left}.
   */
  readonly tasks: readonly TaskReading[]
  /**
   * The open sub-items left out of the work, in the item's order; empty when every one is worked.
   * No task waits for one of them, and the record names each with its reason.
   */
  readonly left: readonly LeftOut[]
}

/** Where one reading stands, for a log or a progress view. */
type ItemReadingPhase =
  | { readonly phase: "reading-item" }
  | { readonly phase: "reading-parts"; readonly parts: number }
  | { readonly phase: "recording" }
  | { readonly phase: "ready"; readonly branch: string }

/**
 * What one reader did, told as the host decides it, for a progress view: the item's reader and each
 * task's reader start and end, a reader is replaced by a fresh one, and a task is read again because
 * a task it waited for was left out. A task without `key` is the item's own reader. Never carries a
 * reply: only the facts the host keeps (a count, or the reason a task is left out).
 */
type ItemReaderEvent =
  | { readonly kind: "item-started"; readonly model: string }
  | { readonly kind: "item-read"; readonly tasks: number }
  | { readonly kind: "item-rejected"; readonly reason: string }
  | { readonly kind: "item-rereads"; readonly used: number; readonly limit: number }
  | { readonly kind: "task-again"; readonly key: string }
  | { readonly kind: "task-started"; readonly key: string }
  | { readonly kind: "task-read"; readonly key: string; readonly files: number }
  | { readonly kind: "task-left"; readonly key: string; readonly reason: string }
  | { readonly kind: "reader-replaced"; readonly key?: string }

/** One reading request; `onPhase(undefined)` means it ended without a ready branch. */
interface ItemReadingRequest {
  /** The conversation the readers run under and the report reaches. */
  readonly sessionId: string
  readonly source: WorkSource["name"]
  /** The item as its source read it whole, with its comments where the source reads them. */
  readonly item: WorkItem
  readonly onPhase: (phase: ItemReadingPhase | undefined) => void
  /** Told what each reader did; a callback that throws changes nothing of the reading. */
  readonly onReader?: (event: ItemReaderEvent) => void
  /** Stops the reading; its readers are interrupted and nothing is recorded. */
  readonly signal: AbortSignal
}

/**
 * How one reading ended. Only `ready` leaves a branch: it holds the item's one plan, `plan`, which
 * the host wrote and validated from the tasks that can be worked; a sub-item a reader found cannot
 * be worked is left out of it (`reading.left`) and never declines the item. `declined` means nothing
 * of the item can be worked as written: its reader declined it whole, or every one of its tasks was
 * declined, in which case `left` holds each sub-item with its reason. `stopped` means its signal
 * aborted, never a failure of the item. A reading that fails or stops leaves no branch behind.
 */
type ItemReadingOutcome =
  | {
      readonly kind: "ready"
      readonly branch: string
      readonly plan: string
      readonly reading: ItemReading
    }
  | { readonly kind: "declined"; readonly cause: string; readonly left?: readonly LeftOut[] }
  | { readonly kind: "stopped"; readonly cause: string }
  | { readonly kind: "failed"; readonly cause: string }

export type {
  ItemReaderEvent,
  ItemReading,
  ItemReadingOutcome,
  ItemReadingPhase,
  ItemReadingRequest,
  LeftOut,
  ReadCheck,
  ReadRole,
  TaskReading,
}
