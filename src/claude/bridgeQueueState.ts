/**
 * Shared state of the bridge queue: the registered state's shape, the settled
 * outcome record, and the helpers every queue operation reads or mutates.
 * Process-wide state is registered by bridgeQueue.ts; nothing here is a singleton.
 */

import { asRefusal } from "../errorMessage.ts"
import {
  type BridgeRefusalReason,
  HOST_REQUEST_ID_PATTERN,
  type HostReplyResult,
  type HostRequest,
  MAX_POLL_ITEMS,
  MAX_SETTLED_IDS,
} from "./bridgeProtocol.ts"
import type { HeldPoll } from "./bridgeQueuePoll.ts"

/** How an id left the queue: acked by the mod, or cancelled because its enqueuers timed out. */
type SettledOutcome = "acked" | "cancelled"

/** The refusal arm of a host_reply result. */
type Refusal = Extract<HostReplyResult, { readonly ok: false }>

/** Resolve and reject callbacks of one enqueue promise. */
interface EnqueueTarget {
  readonly resolve: (payload: unknown) => void
  readonly reject: (error: Error) => void
}

/** One enqueuer waiting for its reply, with the timer that cancels it. */
interface Waiter extends EnqueueTarget {
  readonly timer: ReturnType<typeof setTimeout>
}

/** One unacked item and every enqueuer that shares it (ui.refresh coalesces). */
interface PendingItem {
  request: HostRequest
  readonly waiters: Waiter[]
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
function refused(reason: BridgeRefusalReason): Error {
  return new Error(asRefusal(reason))
}

/** A refusal reply for a host_reply or host_poll argument or state problem. */
function refusal(reason: BridgeRefusalReason, message: string): Refusal {
  return { ok: false, reason, message }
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
  if (state.settled.size > MAX_SETTLED_IDS) {
    const oldest = state.settled.keys().next()
    if (oldest.done !== true) {
      state.settled.delete(oldest.value)
    }
  }
}

/** The unacked requests one poll returns, bounded by MAX_POLL_ITEMS. */
function snapshot(state: QueueState): readonly HostRequest[] {
  return [...state.unacked.values()].slice(0, MAX_POLL_ITEMS).map((pending) => pending.request)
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

export type { EnqueueTarget, PendingItem, QueueState, Refusal, SettledOutcome, Waiter }
export { createState, detach, refusal, refused, remember, snapshot }
