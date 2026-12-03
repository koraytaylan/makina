/** Bridge queue harness: seeded queue ids, bounds and the queues a suite creates and closes. */

import { registryKey, reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import type { BridgeJson, HostRequest } from "../src/bridgeProtocol.ts"
import {
  BRIDGE_QUEUE_REGISTRY_NAME,
  type BridgeProducer,
  createBridgeQueue,
} from "../src/bridgeQueue.ts"
import { createState, type SubscriptionEnd } from "../src/bridgeQueueState.ts"

const QUEUE_KEY = registryKey(BRIDGE_QUEUE_REGISTRY_NAME)
const host = globalThis as typeof globalThis & Record<symbol, unknown>

/** The shared queue state, as every queue handle reads it. */
function queueState() {
  return reloadSafeRegistry(BRIDGE_QUEUE_REGISTRY_NAME, createState)
}

/** Prefix of the queue ids the suite seeds, standing in for the id a producer would issue. */
export const NONCE = "testnonce"
export const FIRST_ID = `${NONCE}-1`
export const SECOND_ID = `${NONCE}-2`
export const UNISSUED_ID = `${NONCE}-999`
/** A cancel signal no test aborts, for requests that are not cancelled. */
export const UNCANCELLED = new AbortController().signal
/** Bound on any promise the suite awaits, so a hung queue fails instead of stalling. */
export const AWAIT_MS = 2000
/** `"é"` is four UTF-8 bytes of JSON text. */
export const QUOTED_E_ACUTE_BYTES = 4
export const NULL_JSON_BYTES = 4
export const OVERSIZE_ID_LENGTH = 70

export const created: BridgeProducer[] = []

export function newQueue(): BridgeProducer {
  const queue = createBridgeQueue()
  created.push(queue)
  return queue
}

/** Adds an unacked item the way a producer would, so the delivery and ack paths have one to carry. */
export function seedItem(id: string, payload: BridgeJson): void {
  queueState().unacked.set(id, { id, payload })
}

/** A subscriber that records each request it is pushed and how its subscription was ended. */
export function recordingSubscriber() {
  const pushed: HostRequest[] = []
  const ends: SubscriptionEnd[] = []
  return {
    pushed,
    ends,
    subscriber: {
      push: (request: HostRequest) => {
        pushed.push(request)
      },
      end: (reason: SubscriptionEnd) => {
        ends.push(reason)
      },
    },
  }
}

/** The number of requests the queue still holds unacked, read from its shared state. */
export function queuedCount(): number {
  return queueState().unacked.size
}

/** Whether the shared queue state is closed. */
export function queueClosed(): boolean {
  return queueState().closed
}

/** Unwraps a bridge result, failing the test with `what` and the refusal reason when it was refused. */
export function okOrThrow<T extends { readonly ok: boolean }>(
  result: T,
  what: string,
): Extract<T, { readonly ok: true }> {
  if (!result.ok) {
    if ("reason" in result) {
      throw new Error(`${what} refused: ${String(result.reason)}`)
    }
    throw new Error(`${what} refused`)
  }
  return result as Extract<T, { readonly ok: true }>
}

/** Settles `promise` to one value: `onResolved` on success, `onRejected` rendering its rejection. */
export function settleTo<R>(
  promise: Promise<unknown>,
  onResolved: () => R,
  onRejected: (error: unknown) => R,
): Promise<R> {
  return promise.then(onResolved, onRejected)
}

/** The acknowledgement a first reply to `id` returns. */
export const acked = (id: string) => ({ ok: true as const, id, status: "acked" as const })

export async function closeQueues(): Promise<void> {
  await Promise.all(created.splice(0).map((queue) => queue.close()))
  delete host[QUEUE_KEY]
}
