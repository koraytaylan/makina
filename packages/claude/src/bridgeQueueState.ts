/**
 * Shared state of the bridge queue: the registered state's shape and the helpers every queue
 * operation reads or mutates. Process-wide state is registered by bridgeQueue.ts; nothing here is a
 * singleton. Items enter `unacked` only through the producer's enqueue in bridgeQueue.ts.
 */

import { encodedByteLength } from "./bridgeGuards.ts"
import { forgetOldestSettled } from "./bridgePoll.ts"
import {
  type BridgeJson,
  type HostRequest,
  MAX_POLL_BYTES,
  MAX_POLL_ITEMS,
  POLL_REPLY_ENVELOPE_BYTES,
} from "./bridgeProtocol.ts"
import type { HeldPoll } from "./bridgeQueuePoll.ts"

/** A producer waiting for the payload the mod replies to one request with. */
interface ReplyWaiter {
  readonly resolve: (payload: BridgeJson) => void
  readonly reject: (error: Error) => void
}

/** Process-wide queue state, registered once so a reloaded module reuses it. */
interface QueueState {
  closed: boolean
  readonly unacked: Map<string, HostRequest>
  /** The requests whose producer waits for the mod's reply, by queue id. */
  readonly waiters: Map<string, ReplyWaiter>
  /** Ids acked recently, so a repeated reply reports already-acked. */
  readonly settled: Set<string>
  held: HeldPoll | undefined
}

/** Builds an empty, open queue. */
function createState(): QueueState {
  return {
    closed: false,
    unacked: new Map(),
    waiters: new Map(),
    settled: new Set(),
    held: undefined,
  }
}

/**
 * The unacked requests one poll returns, in queue order, within MAX_POLL_ITEMS and the byte budget
 * left after the reply envelope; the rest stay queued for a later poll. A poll always returns at
 * least one item, so an oversized head cannot stall the queue.
 */
function deliverQueued(state: QueueState): readonly HostRequest[] {
  const budget = MAX_POLL_BYTES - POLL_REPLY_ENVELOPE_BYTES
  const delivered: HostRequest[] = []
  let bytes = 0
  for (const request of state.unacked.values()) {
    if (delivered.length === MAX_POLL_ITEMS) {
      break
    }
    const size = encodedByteLength(request)
    if (delivered.length > 0 && bytes + size > budget) {
      break
    }
    bytes += size
    delivered.push(request)
  }
  return delivered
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

export type { QueueState, ReplyWaiter }
export { createState, deliverQueued, detach }
