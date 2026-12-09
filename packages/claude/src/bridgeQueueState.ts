/**
 * Shared state of the bridge queue: the registered state's shape and the helpers every queue
 * operation reads or mutates. Process-wide state is registered by bridgeQueue.ts; nothing here is a
 * singleton. Items enter `unacked` only through the producer's enqueue in bridgeQueue.ts.
 */

import type { BridgeJson, HostRequest } from "./bridgeProtocol.ts"
import { forgetOldestSettled } from "./settledIds.ts"

/** A producer waiting for the payload the mod replies to one request with. */
interface ReplyWaiter {
  readonly resolve: (payload: BridgeJson) => void
  readonly reject: (error: Error) => void
}

/** Why the queue stopped pushing to a subscriber: a newer one attached, or the queue closed. */
type SubscriptionEnd = "superseded" | "closed"

/** The attached mod's end of the queue: each request is pushed as it is queued, never asked for. */
interface QueueSubscriber {
  readonly push: (request: HostRequest) => void
  /** Called once when the queue stops pushing to this subscriber on its own account. */
  readonly end: (reason: SubscriptionEnd) => void
}

/** The one ui.refresh the queue holds: whether a subscriber was pushed it, and whether a refresh coalesced into it since. */
interface PendingRefresh {
  readonly id: string
  pushed: boolean
  again: boolean
}

/** Process-wide queue state, registered once so a reloaded module reuses it. */
interface QueueState {
  closed: boolean
  readonly unacked: Map<string, HostRequest>
  /** The requests whose producer waits for the mod's reply, by queue id. */
  readonly waiters: Map<string, ReplyWaiter>
  /** Ids acked recently, so a repeated reply reports already-acked. */
  readonly settled: Set<string>
  /** The one subscriber the queue pushes to; a newer one supersedes it. */
  subscriber: QueueSubscriber | undefined
  /** The last ui.refresh queued; it is pending while its id is still unacked. */
  refresh: PendingRefresh | undefined
}

/** Builds an empty, open queue. */
function createState(): QueueState {
  return {
    closed: false,
    unacked: new Map(),
    waiters: new Map(),
    settled: new Set(),
    subscriber: undefined,
    refresh: undefined,
  }
}

/** Removes an acked item and records its id as settled; undefined when the id is not unacked. */
function detach(state: QueueState, id: string): HostRequest | undefined {
  const request = state.unacked.get(id)
  if (request === undefined) {
    return undefined
  }
  state.unacked.delete(id)
  state.settled.add(id)
  forgetOldestSettled(state.settled)
  return request
}

export type { PendingRefresh, QueueState, QueueSubscriber, ReplyWaiter, SubscriptionEnd }
export { createState, detach }
