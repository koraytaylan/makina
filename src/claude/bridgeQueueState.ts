/**
 * Shared state of the bridge queue: the registered state's shape, the settled
 * outcome record, and the helpers every queue operation reads or mutates.
 * Process-wide state is registered by bridgeQueue.ts; nothing here is a singleton.
 */

import { asRefusal } from "../errorMessage.ts"
import {
  type BridgeRefusalReason,
  encodedByteLength,
  forgetOldestSettled,
  HOST_REQUEST_ID_PATTERN,
  type HostRequest,
  MAX_POLL_BYTES,
  MAX_POLL_ITEMS,
  POLL_REPLY_ENVELOPE_BYTES,
} from "./bridgeProtocol.ts"
import type { HeldPoll } from "./bridgeQueuePoll.ts"

/** How an id left the queue: acked by the mod, or cancelled because its enqueuers timed out. */
type SettledOutcome = "acked" | "cancelled"

/** Resolve and reject callbacks of one enqueue promise. */
interface EnqueueTarget {
  readonly resolve: (payload: unknown) => void
  readonly reject: (error: Error) => void
}

/** One enqueuer waiting for its reply, with the timer that cancels it. */
interface Waiter extends EnqueueTarget {
  readonly timer: ReturnType<typeof setTimeout>
}

/**
 * One unacked item and every enqueuer that shares it. A ui.refresh coalesces only while
 * no poll has returned it: a mod that already holds the item's payload never sees a later one.
 */
interface PendingItem {
  request: HostRequest
  readonly waiters: Waiter[]
  delivered: boolean
}

/** Process-wide queue state, registered once so a reloaded module reuses it. */
interface QueueState {
  readonly nonce: string
  sequence: number
  closed: boolean
  readonly unacked: Map<string, PendingItem>
  readonly settled: Map<string, SettledOutcome>
  held: HeldPoll | undefined
}

/** A refusal rejection, classified by its `refused:` reason through the errorMessage helpers. */
function refusedError(reason: BridgeRefusalReason): Error {
  return new Error(asRefusal(reason))
}

/** Builds an empty queue; the boot nonce must form a valid queue id. */
function createState(random: () => string): QueueState {
  const nonce = random()
  if (!HOST_REQUEST_ID_PATTERN.test(`${nonce}-1`)) {
    throw new Error("bridge boot nonce must be 1-64 ASCII alphanumerics")
  }
  return {
    nonce,
    sequence: 0,
    closed: false,
    unacked: new Map(),
    settled: new Map(),
    held: undefined,
  }
}

/** Records an id's outcome, forgetting the oldest record once MAX_SETTLED_IDS is exceeded. */
function remember(state: QueueState, id: string, outcome: SettledOutcome): void {
  state.settled.set(id, outcome)
  forgetOldestSettled(state.settled)
}

/**
 * The unacked requests one poll returns, in queue order, within MAX_POLL_ITEMS and the byte budget
 * left after the reply envelope; the rest stay queued for a later poll. Each returned item is marked
 * delivered. A poll always returns at least one item, so an oversized head cannot stall the queue.
 */
function deliverQueued(state: QueueState): readonly HostRequest[] {
  const budget = MAX_POLL_BYTES - POLL_REPLY_ENVELOPE_BYTES
  const delivered: HostRequest[] = []
  let bytes = 0
  for (const pending of state.unacked.values()) {
    if (delivered.length === MAX_POLL_ITEMS) {
      break
    }
    const size = encodedByteLength(pending.request)
    if (delivered.length > 0 && bytes + size > budget) {
      break
    }
    bytes += size
    pending.delivered = true
    delivered.push(pending.request)
  }
  return delivered
}

/** Removes an item, records its outcome and clears its waiters' timers. */
function detach(state: QueueState, id: string, outcome: SettledOutcome): PendingItem | undefined {
  const pending = state.unacked.get(id)
  if (pending === undefined) {
    return undefined
  }
  state.unacked.delete(id)
  remember(state, id, outcome)
  for (const waiter of pending.waiters) {
    clearTimeout(waiter.timer)
  }
  return pending
}

export type { EnqueueTarget, PendingItem, QueueState, SettledOutcome, Waiter }
export { createState, deliverQueued, detach, refusedError }
