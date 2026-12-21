/**
 * The writing of one work card for the work that owns it: the card is changed by a pure reducer, each
 * change is saved in order, and the card is removed when the work ends. Reporting never changes the
 * work: a write that fails is logged and journaled, and nothing here throws or rejects.
 */
import { errorMessage } from "./errorMessage.ts"
import { journalFailure } from "./journal.ts"
import type { WorkCard } from "./workCardShape.ts"
import { removeWorkCard, saveWorkCard } from "./workCards.ts"

/** One card's writer. */
interface WorkCardLine {
  /** Start saving the card under the repository `root` belongs to; the card as it stands is saved now. */
  readonly bind: (root: string) => void
  /** Settles once every write asked for so far did; never rejects. */
  readonly written: () => Promise<void>
  /** Change the card by `change`, which is given the time of the change; a reducer that throws changes nothing. */
  readonly update: (change: (card: WorkCard, at: number) => WorkCard) => void
  /** Remove the card once every earlier write settled; settles even when a write failed. */
  readonly end: () => Promise<void>
  /** Change the card a last time and leave it on disk; later changes are ignored. */
  readonly keep: (change: (card: WorkCard, at: number) => WorkCard) => Promise<void>
}

/** The line of the card `initial`, not saved until it is bound. */
function workCardLine(initial: WorkCard, log: (message: string) => void): WorkCardLine {
  let card = initial
  let root: string | undefined
  let ended = false
  let tail: Promise<void> = Promise.resolve()
  const queue = (what: string, job: (target: string) => Promise<void>): void => {
    const target = root
    if (target === undefined) {
      return
    }
    tail = tail
      .then(() => job(target))
      .catch((error: unknown) => {
        journalFailure("work card", error, { id: card.id })
        log(`work card ${card.id} could not be ${what}: ${errorMessage(error)}`)
      })
  }
  const update = (change: (card: WorkCard, at: number) => WorkCard): void => {
    if (ended) {
      return
    }
    const at = Date.now()
    try {
      card = { ...change(card, at), updatedAt: at }
    } catch (error) {
      journalFailure("work card", error, { id: card.id })
      log(`work card ${card.id} could not be changed: ${errorMessage(error)}`)
      return
    }
    const saved = card
    queue("saved", (target) => saveWorkCard(target, saved))
  }
  return {
    bind(directory) {
      if (root !== undefined || ended) {
        return
      }
      root = directory
      const saved = card
      queue("saved", (target) => saveWorkCard(target, saved))
    },
    update,
    written: () => tail,
    keep(change) {
      update(change)
      ended = true
      return tail
    },
    end() {
      ended = true
      const { id } = card
      queue("removed", (target) => removeWorkCard(target, id))
      return tail
    },
  }
}

export type { WorkCardLine }
export { workCardLine }
