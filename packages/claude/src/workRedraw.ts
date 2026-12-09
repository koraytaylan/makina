/**
 * What redraws the dashboard pane besides the stage feed: work outside a run changing in this process.
 * An item being read, a plan being authored and the watch's own steps are not run stages, so no stage
 * report asks for their redraw.
 */

import { onWatchActivityChange } from "@makina/core/watchActivityRecord.ts"
import { onWorkChange } from "@makina/core/workCards.ts"
import type { BridgeProducer } from "./bridgeQueue.ts"

/**
 * Asks the mod to redraw whenever work outside a run changes in this process: a work card written or
 * removed (an item being read, a plan being authored) and the watch's activity record. Reporting never
 * changes the work, so a redraw a closed queue refuses is dropped. Answers the function that stops it,
 * which the engine's unload calls.
 */
function redrawOnWorkChange(queue: BridgeProducer): () => void {
  const redraw = (): void => {
    queue.enqueue({ kind: "ui.refresh" })
  }
  const stops = [onWorkChange(redraw), onWatchActivityChange(redraw)]
  return () => {
    for (const stop of stops) {
      stop()
    }
  }
}

export { redrawOnWorkChange }
