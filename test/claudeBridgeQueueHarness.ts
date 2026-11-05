/** Bridge queue harness: seeded queue ids, bounds and the queues a suite creates and closes. */

import {
  BRIDGE_POLL_WAIT_MS,
  type BridgeJson,
  MAX_LOOP_ID_LENGTH,
} from "../src/claude/bridgeProtocol.ts"
import { BRIDGE_QUEUE_REGISTRY_NAME, createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { createState } from "../src/claude/bridgeQueueState.ts"
import type { BridgeQueue } from "../src/claude/contract.ts"
import { registryKey, reloadSafeRegistry } from "../src/hostRegistry.ts"

const QUEUE_KEY = registryKey(BRIDGE_QUEUE_REGISTRY_NAME)
const host = globalThis as typeof globalThis & Record<symbol, unknown>

/** The shared queue state, as every queue handle reads it. */
function queueState() {
  return reloadSafeRegistry(BRIDGE_QUEUE_REGISTRY_NAME, createState)
}

/** Prefix of the queue ids the suite seeds, standing in for the id a producer would issue. */
export const NONCE = "testnonce"
export const LOOP = "loop"
export const FIRST_ID = `${NONCE}-1`
export const SECOND_ID = `${NONCE}-2`
export const UNISSUED_ID = `${NONCE}-999`
export const HELD = { waitMs: BRIDGE_POLL_WAIT_MS, loopId: LOOP }
export const NOTHING = { ok: true as const, items: [], closed: false }
/** A cancel signal no test aborts, for polls that are not cancelled. */
export const UNCANCELLED = new AbortController().signal
/** A hold that expires on its own, well under the suite's await bound. */
export const SHORT_WAIT_MS = 10
/** Bound on any promise the suite awaits, so a hung queue fails instead of stalling. */
export const AWAIT_MS = 2000
/** `"é"` is four UTF-8 bytes of JSON text. */
export const QUOTED_E_ACUTE_BYTES = 4
export const NULL_JSON_BYTES = 4
export const FRACTIONAL_WAIT_MS = 1.5
export const OVERSIZE_ID_LENGTH = 70
export const OVERSIZE_LOOP_ID_LENGTH = MAX_LOOP_ID_LENGTH + 1
export const OUT_OF_RANGE_WAIT_MS = BRIDGE_POLL_WAIT_MS + 1

export const created: BridgeQueue[] = []

export function newQueue(): BridgeQueue {
  const queue = createBridgeQueue()
  created.push(queue)
  return queue
}

/** Adds an unacked item the way a producer would, so the delivery and ack paths have one to carry. */
export function seedItem(id: string, payload: BridgeJson): void {
  queueState().unacked.set(id, { id, payload })
}

/** The number of requests the queue still holds unacked, read from its shared state without a poll. */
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
