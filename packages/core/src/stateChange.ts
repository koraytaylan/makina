/**
 * What the Now view reads that no work card or watch record carries, changing in this process: a
 * tracker item's record, the settings and an approval. A host that draws on demand listens, so none of
 * them waits for its next unrelated redraw.
 */
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { journalFailure } from "./journal.ts"

type StateChangeListener = () => void

function stateListeners(): Set<StateChangeListener> {
  return reloadSafeRegistry("stateChange.listeners", () => new Set<StateChangeListener>())
}

/**
 * Ask to be told after every change this process makes. A listener that throws is journaled and
 * swallowed. Answers the function that stops the telling.
 */
function onStateChange(listener: StateChangeListener): () => void {
  stateListeners().add(listener)
  return () => {
    stateListeners().delete(listener)
  }
}

function tellStateChange(): void {
  for (const listener of [...stateListeners()]) {
    try {
      listener()
    } catch (error) {
      journalFailure("state change listener", error)
    }
  }
}

export { onStateChange, tellStateChange }
