import { type HostPollResult, type HostRequest, MAX_SETTLED_IDS } from "./bridgeProtocol.ts"

/**
 * The ok arm of a poll answer: the items delivered, whether the queue closed, and whether a newer
 * poll superseded this one. `superseded` is set only when true, so the wire shape stays minimal.
 */
function pollAnswer(
  items: readonly HostRequest[],
  closed: boolean,
  superseded = false,
): Extract<HostPollResult, { readonly ok: true }> {
  if (superseded) {
    return { ok: true, items, closed, superseded: true }
  }
  return { ok: true, items, closed }
}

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

export { forgetOldestSettled, pollAnswer }
