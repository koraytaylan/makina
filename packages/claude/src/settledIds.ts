import { MAX_SETTLED_IDS } from "./bridgeProtocol.ts"

/**
 * Forgets the oldest record of a settled-id collection once it exceeds MAX_SETTLED_IDS. Insertion
 * order is age, so the first key is the oldest; both the mod's acked set and the queue's outcomes use it.
 */
function forgetOldestSettled(settled: {
  readonly size: number
  keys: () => Iterable<string>
  delete: (key: string) => boolean
}): void {
  if (settled.size <= MAX_SETTLED_IDS) {
    return
  }
  const [oldest] = settled.keys()
  if (oldest !== undefined) {
    settled.delete(oldest)
  }
}

export { forgetOldestSettled }
