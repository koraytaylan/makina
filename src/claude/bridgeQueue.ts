/**
 * Bridge queue of the Claude Code engine: host requests wait here until the mod
 * acks them with host_reply. Delivery is at-least-once: host_poll returns every
 * unacked item on each call, so a poll whose response was lost is answered again.
 * The main-session producer enqueues requests, wakes a held poll on each new one,
 * coalesces ui.refresh while one is unacked, and lets a caller wait for one ack
 * under a bounded timer. The state lives in reloadSafeRegistry; close() marks that
 * shared state closed and settles every waiter.
 */

import { reloadSafeRegistry } from "../hostRegistry.ts"
import {
  type BridgeRefusal,
  bridgeRefusal,
  encodedByteLength,
  type HostReplyResult,
  MAX_PAYLOAD_BYTES,
  type PollRequest,
  pollAnswer,
  type ReplyRequest,
} from "./bridgeProtocol.ts"
import { poll } from "./bridgeQueuePoll.ts"
import { createState, deliverQueued, detach, type QueueState } from "./bridgeQueueState.ts"
import { type HostRequestPayload, isHostRequestPayload } from "./bridgeRequests.ts"
import type { BridgeQueue } from "./contract.ts"

/** Registry name of the bridge queue state; tests reach it through registryKey, never a re-spelled symbol. */
const BRIDGE_QUEUE_REGISTRY_NAME = "claude-bridge-queue"
/** Registry name of the ack waiters, shared by every handle over one queue state. */
const BRIDGE_WAITERS_REGISTRY_NAME = "claude-bridge-ack-waiters"
/** Registry name of the request sequence, so ids stay unique across queue resets in one process. */
const BRIDGE_SEQUENCE_REGISTRY_NAME = "claude-bridge-sequence"

/** Prefix of every queue id the producer issues; it satisfies HOST_REQUEST_ID_PATTERN. */
const REQUEST_ID_PREFIX = "req"
/** Longest a producer waits for one ack; a longer wait is a caller error, never clamped. */
const MAX_ACK_WAIT_MS = 60_000

/** How an awaited ack settled. */
type AckOutcome = "acked" | "timed-out" | "aborted" | "closed" | "unknown-id"

/** An enqueued request: queued, or coalesced into the unacked request it repeats. */
interface EnqueueAccepted {
  readonly ok: true
  readonly id: string
  readonly status: "queued" | "coalesced"
}

/** Result of enqueue: the accepted request, or the refusal that left the queue unchanged. */
type EnqueueResult = EnqueueAccepted | BridgeRefusal

/** Settles one awaited ack with its outcome. */
type AckWaiter = (outcome: AckOutcome) => void

/** The ack waiters of each id that has any, shared by every handle over one queue state. */
type AckWaiters = Map<string, Set<AckWaiter>>

/** The bounds of one awaited ack: its timer and the caller's cancel signal. */
interface AckWait {
  readonly timeoutMs: number
  readonly cancel: AbortSignal
}

/** The queue plus the producer surface the main-session Notifier uses. */
interface BridgeProducer extends BridgeQueue {
  /** Queues one request for the mod; refuses without mutating when the queue is closed or the payload is unknown or oversized. */
  readonly enqueue: (payload: HostRequestPayload) => EnqueueResult
  /** Resolves once request `id` is acked, times out, is aborted, or the queue closes; throws a RangeError for a wait outside MAX_ACK_WAIT_MS. */
  readonly awaitAck: (id: string, wait: AckWait) => Promise<AckOutcome>
}

/** Acks an unacked item, or classifies an id that already left the queue. */
function settleReply(state: QueueState, id: string): HostReplyResult {
  if (detach(state, id) !== undefined) {
    return { ok: true, id, status: "acked" }
  }
  if (state.settled.has(id)) {
    return { ok: true, id, status: "already-acked" }
  }
  return bridgeRefusal("unknown-id", "no queued request has this id")
}

/** Wakes every waiter of one id, then forgets them. */
function settleWaiters(waiters: AckWaiters, id: string, outcome: AckOutcome): void {
  const pending = waiters.get(id)
  if (pending === undefined) {
    return
  }
  waiters.delete(id)
  for (const wake of pending) {
    wake(outcome)
  }
}

/** Answers one host_reply: the refusal for a closed queue, otherwise the ack, which wakes that id's waiters. */
function reply(state: QueueState, waiters: AckWaiters, args: ReplyRequest): HostReplyResult {
  if (state.closed) {
    return bridgeRefusal("closed", "the bridge is closed")
  }
  const result = settleReply(state, args.id)
  if (result.ok) {
    settleWaiters(waiters, args.id, "acked")
  }
  return result
}

/** Marks the state closed, resolves the held poll, discards the queued items and settles every waiter. */
function closeState(state: QueueState, waiters: AckWaiters): void {
  state.closed = true
  state.held?.settle(pollAnswer([], true))
  state.unacked.clear()
  state.settled.clear()
  for (const id of [...waiters.keys()]) {
    settleWaiters(waiters, id, "closed")
  }
}

/** The id of the unacked ui.refresh request, when one is still waiting to be acked. */
function pendingRefreshId(state: QueueState): string | undefined {
  for (const request of state.unacked.values()) {
    if (isHostRequestPayload(request.payload) && request.payload.kind === "ui.refresh") {
      return request.id
    }
  }
  return undefined
}

/** Issues the next queue id: the prefix, a hyphen and a sequence that never repeats in this process. */
function nextRequestId(): string {
  const sequence = reloadSafeRegistry(BRIDGE_SEQUENCE_REGISTRY_NAME, () => ({ next: 1 }))
  const id = `${REQUEST_ID_PREFIX}-${sequence.next}`
  sequence.next += 1
  return id
}

/**
 * Queues one request and wakes a held poll so it delivers at once. A ui.refresh repeats the one
 * still unacked, so it coalesces instead of queueing again. Every refusal leaves the queue unchanged.
 */
function enqueue(state: QueueState, payload: HostRequestPayload): EnqueueResult {
  if (state.closed) {
    return bridgeRefusal("closed", "the bridge is closed")
  }
  if (!isHostRequestPayload(payload)) {
    return bridgeRefusal("invalid-arguments", "host request payload is not a known request kind")
  }
  if (encodedByteLength(payload) > MAX_PAYLOAD_BYTES) {
    return bridgeRefusal(
      "payload-too-large",
      `host request payload exceeds ${MAX_PAYLOAD_BYTES} bytes`,
    )
  }
  if (payload.kind === "ui.refresh") {
    const pending = pendingRefreshId(state)
    if (pending !== undefined) {
      return { ok: true, id: pending, status: "coalesced" }
    }
  }
  const id = nextRequestId()
  state.unacked.set(id, { id, payload })
  state.held?.settle(pollAnswer(deliverQueued(state), false))
  return { ok: true, id, status: "queued" }
}

/** Registers one waiter under its id. */
function addWaiter(waiters: AckWaiters, id: string, wake: AckWaiter): void {
  const pending = waiters.get(id) ?? new Set<AckWaiter>()
  pending.add(wake)
  waiters.set(id, pending)
}

/**
 * Resolves once request `id` settles, under the wait's timer and cancel signal. A request that
 * already left the queue settles at once: acked when it was settled, unknown otherwise.
 */
function awaitAck(
  state: QueueState,
  waiters: AckWaiters,
  id: string,
  wait: AckWait,
): Promise<AckOutcome> {
  const { timeoutMs, cancel } = wait
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_ACK_WAIT_MS) {
    throw new RangeError(`ack wait must be an integer from 0 to ${MAX_ACK_WAIT_MS} ms`)
  }
  if (state.closed) {
    return Promise.resolve("closed")
  }
  if (cancel.aborted) {
    return Promise.resolve("aborted")
  }
  if (!state.unacked.has(id)) {
    if (state.settled.has(id)) {
      return Promise.resolve("acked")
    }
    return Promise.resolve("unknown-id")
  }
  return new Promise<AckOutcome>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const wake: AckWaiter = (outcome) => {
      clearTimeout(timer)
      cancel.removeEventListener("abort", onAbort)
      waiters.get(id)?.delete(wake)
      resolve(outcome)
    }
    const onAbort = (): void => wake("aborted")
    timer = setTimeout(() => wake("timed-out"), timeoutMs)
    cancel.addEventListener("abort", onAbort, { once: true })
    addWaiter(waiters, id, wake)
  })
}

/**
 * Creates the bridge queue over the shared registry state. A closed state belongs to an unloaded
 * predecessor, so a successor in this process starts fresh.
 *
 * @returns The queue whose poll, reply, close and producer surface share the registered state.
 */
function createBridgeQueue(): BridgeProducer {
  const state = reloadSafeRegistry(BRIDGE_QUEUE_REGISTRY_NAME, createState)
  if (state.closed) {
    Object.assign(state, createState())
  }
  const waiters = reloadSafeRegistry(BRIDGE_WAITERS_REGISTRY_NAME, (): AckWaiters => new Map())
  return {
    poll: (args: PollRequest, cancel: AbortSignal) => poll(state, args, cancel),
    reply: (args) => reply(state, waiters, args),
    status: (commands) => ({
      ok: true,
      queued: state.unacked.size,
      closed: state.closed,
      commands: [...commands],
    }),
    enqueue: (payload) => enqueue(state, payload),
    awaitAck: (id, wait) => awaitAck(state, waiters, id, wait),
    close: () => {
      if (!state.closed) {
        closeState(state, waiters)
      }
      return Promise.resolve()
    },
  }
}

export type { AckOutcome, AckWait, BridgeProducer, EnqueueAccepted, EnqueueResult }
export { BRIDGE_QUEUE_REGISTRY_NAME, createBridgeQueue, MAX_ACK_WAIT_MS }
