import type { HostStatusResult } from "../src/claude/bridgeProtocol.ts"
import {
  BRIDGE_POLL_WAIT_MS,
  MAX_BRIDGE_TOKEN_LENGTH,
  MAX_LOOP_ID_LENGTH,
} from "../src/claude/bridgeProtocol.ts"
import { BRIDGE_QUEUE_REGISTRY_NAME, createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import type { BridgeQueue } from "../src/claude/contract.ts"
import { registryKey } from "../src/hostRegistry.ts"

export const QUEUE_KEY = registryKey(BRIDGE_QUEUE_REGISTRY_NAME)
export const host = globalThis as typeof globalThis & Record<symbol, unknown>
export const NONCE = "testnonce"
export const LOOP = "loop"
export const TOKEN = "t"
export const FIRST_ID = `${NONCE}-1`
export const SECOND_ID = `${NONCE}-2`
export const UNISSUED_ID = `${NONCE}-999`
export const HELD = { waitMs: BRIDGE_POLL_WAIT_MS, loopId: LOOP }
export const NOTHING = { ok: true as const, items: [], closed: false }
export const CLOSED_OUTCOME = "Error: refused: closed"
/** A hold that expires on its own, well under the suite's await bound. */
export const SHORT_WAIT_MS = 10
export const TINY_TIMEOUT_MS = 5
/** Bound on any promise the suite awaits, so a hung queue fails instead of stalling. */
export const AWAIT_MS = 2000
/** `"é"` is four UTF-8 bytes of JSON text. */
export const QUOTED_E_ACUTE_BYTES = 4
export const NULL_JSON_BYTES = 4
export const FRACTIONAL_WAIT_MS = 1.5
export const OVERSIZE_ID_LENGTH = 70
export const OVERSIZE_LOOP_ID_LENGTH = MAX_LOOP_ID_LENGTH + 1
export const OVERSIZE_TOKEN_LENGTH = MAX_BRIDGE_TOKEN_LENGTH + 1
export const OUT_OF_RANGE_WAIT_MS = BRIDGE_POLL_WAIT_MS + 1

export const created: BridgeQueue[] = []

export function newQueue(options?: { readonly timeoutMs?: number }): BridgeQueue {
  const queue = createBridgeQueue(() => NONCE, options)
  created.push(queue)
  return queue
}

/** Unwraps a poll result, failing the test when the poll was refused. */
export function polled(result: Awaited<ReturnType<BridgeQueue["poll"]>>) {
  if (!result.ok) {
    throw new Error(`poll refused: ${result.reason}`)
  }
  return result
}

/** Reduces an enqueue to its outcome text at once, so a rejection is handled when it happens. */
export function outcomeOf(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => "resolved",
    (error: unknown) => String(error),
  )
}

/** The acknowledgement a first reply to `id` returns. */
export const acked = (id: string) => ({ ok: true as const, id, status: "acked" as const })

export async function closeQueues(): Promise<void> {
  await Promise.all(created.splice(0).map((queue) => queue.close()))
  delete host[QUEUE_KEY]
}

/** Unwraps a status result, failing the test when the status was refused. */
export function statusOf(result: HostStatusResult) {
  if (!result.ok) {
    throw new Error(`status refused: ${result.reason}`)
  }
  return result
}
