/**
 * The card of the reading an intake step starts, kept for a progress view: saved when the reading
 * starts, changed by its phases and reader events, removed when it ends however it ends. Reporting
 * never changes the reading: a card that cannot be built or written is logged and the reading goes on.
 */

import { errorMessage } from "./errorMessage.ts"
import type { ItemReaderEvent, ItemReadingPhase } from "./itemReadingTypes.ts"
import { noop } from "./noop.ts"
import { readingCard, reducedReadingCard } from "./readingCard.ts"
import { workCardLine } from "./workCardLine.ts"
import { workCardWriter } from "./workCards.ts"
import type { WorkItem } from "./workSource.ts"

/** What a reading reports to its card, and the end that removes it. */
interface ReadingCardReport {
  readonly phase: (phase: ItemReadingPhase | undefined) => void
  readonly reader: (event: ItemReaderEvent) => void
  /** Removes the card; settles once its writes did, and never rejects. */
  readonly end: () => Promise<void>
}

/** A report that keeps no card, for a reading whose card could not be built. */
const NO_CARD: ReadingCardReport = {
  phase: noop,
  reader: noop,
  end: () => Promise.resolve(),
}

/** Open the card of the reading of `item` in the repository of `root`, and say what happens to it. */
function openReadingCard(
  context: { readonly root: string; readonly log: (message: string) => void },
  item: WorkItem,
): ReadingCardReport {
  try {
    const line = workCardLine(readingCard(item, Date.now(), workCardWriter()), context.log)
    line.bind(context.root)
    return {
      phase: (phase) =>
        line.update((card, at) => reducedReadingCard(card, { kind: "phase", phase }, at)),
      reader: (event) => line.update((card, at) => reducedReadingCard(card, event, at)),
      end: () => line.end(),
    }
  } catch (error) {
    context.log(`the card of the reading of item ${item.key} was not kept: ${errorMessage(error)}`)
    return NO_CARD
  }
}

export type { ReadingCardReport }
export { openReadingCard }
