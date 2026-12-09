/**
 * Bridge queue of the Claude Code engine: host requests wait here until the mod acks them with
 * host_reply. The queue pushes each request to the one attached subscriber as it is queued, and
 * delivery is at-least-once: a subscriber that attaches is first pushed every request still
 * unacked, so a request whose push was lost with a connection is pushed again. The main-session
 * producer enqueues requests and coalesces ui.refresh while one is unacked; a refresh that coalesced
 * into one already pushed is queued once more when that one is acked. The state lives in
 * reloadSafeRegistry; close() marks that shared state closed and discards its queued items.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { noop } from "@makina/core/noop.ts"
import { encodedByteLength } from "./bridgeGuards.ts"
import {
  type BridgeJson,
  type BridgeRefusal,
  bridgeRefusal,
  type HostReplyResult,
  MAX_PAYLOAD_BYTES,
  MAX_UNACKED_REQUESTS,
  type ReplyRequest,
} from "./bridgeProtocol.ts"
import {
  createState,
  detach,
  type PendingRefresh,
  type QueueState,
  type QueueSubscriber,
} from "./bridgeQueueState.ts"
import { type HostRequestPayload, isHostRequestPayload } from "./bridgeRequests.ts"
import type { BridgeQueue } from "./contract.ts"

/** Registry name of the bridge queue state; tests reach it through registryKey, never a re-spelled symbol. */
const BRIDGE_QUEUE_REGISTRY_NAME = "claude-bridge-queue"
/** Registry name of the request sequence, so ids stay unique across queue resets in one process. */
const BRIDGE_SEQUENCE_REGISTRY_NAME = "claude-bridge-sequence"

/** Prefix of every queue id the producer issues; it satisfies HOST_REQUEST_ID_PATTERN. */
const REQUEST_ID_PREFIX = "req"
/** An enqueued request: queued, or coalesced into the unacked request it repeats. */
interface EnqueueAccepted {
  readonly ok: true
  readonly id: string
  readonly status: "queued" | "coalesced"
}

/** Result of enqueue: the accepted request, or the refusal that left the queue unchanged. */
type EnqueueResult = EnqueueAccepted | BridgeRefusal

/** The queue plus the producer surface the main-session Notifier uses. */
interface BridgeProducer extends BridgeQueue {
  /** Queues one request for the mod; refuses without mutating when the queue is closed or the payload is unknown or oversized. */
  readonly enqueue: (payload: HostRequestPayload) => EnqueueResult
  /**
   * Queues one request and resolves with the payload the mod replies with. It rejects with a refusal when the request
   * is refused or the queue closes first, and when `signal` aborts first, which takes the request off the queue.
   */
  readonly request: (payload: HostRequestPayload, signal: AbortSignal) => Promise<BridgeJson>
}

/** The refusal of a request that waits on a closed queue. */
const CLOSED_QUEUE_MESSAGE = "the connection to Claude Code is closed"

/**
 * Acks an unacked item and hands its payload to a waiting producer, or classifies an id that already
 * left the queue. The ack of a refresh that a later one coalesced into after its push queues one more,
 * since the mod may have read the run view before that later change.
 */
function settleReply(state: QueueState, { id, payload }: ReplyRequest): HostReplyResult {
  if (detach(state, id) !== undefined) {
    state.waiters.get(id)?.resolve(payload)
    state.waiters.delete(id)
    if (state.refresh?.id === id && state.refresh.again) {
      enqueue(state, { kind: "ui.refresh" })
    }
    return { ok: true, id, status: "acked" }
  }
  if (state.settled.has(id)) {
    return { ok: true, id, status: "already-acked" }
  }
  return bridgeRefusal("unknown-id", "no queued request has this id")
}

/** Answers one host_reply: the refusal for a closed queue, otherwise the ack. */
function answerReply(state: QueueState, args: ReplyRequest): HostReplyResult {
  if (state.closed) {
    return bridgeRefusal("closed", CLOSED_QUEUE_MESSAGE)
  }
  return settleReply(state, args)
}

/** Marks the state closed, ends the subscription, refuses every waiting producer and discards the queued items. */
function closeState(state: QueueState): void {
  state.closed = true
  const { subscriber } = state
  state.subscriber = undefined
  subscriber?.end("closed")
  for (const waiter of state.waiters.values()) {
    waiter.reject(new Error(asRefusal(CLOSED_QUEUE_MESSAGE)))
  }
  state.waiters.clear()
  state.unacked.clear()
  state.settled.clear()
}

/** The ui.refresh still waiting to be acked, when there is one. */
function pendingRefresh(state: QueueState): PendingRefresh | undefined {
  const { refresh } = state
  if (refresh === undefined || !state.unacked.has(refresh.id)) {
    return undefined
  }
  return refresh
}

/** Issues the next queue id: the prefix, a hyphen and a sequence that never repeats in this process. */
function nextRequestId(): string {
  const sequence = reloadSafeRegistry(BRIDGE_SEQUENCE_REGISTRY_NAME, () => ({ next: 1 }))
  const id = `${REQUEST_ID_PREFIX}-${sequence.next}`
  sequence.next += 1
  return id
}

/**
 * Keeps the queue within MAX_UNACKED_REQUESTS by dropping the oldest requests no producer waits on:
 * notices, summaries and redraws that no mod took. A request a producer waits on is never dropped,
 * the one just queued included when it is `waited`, before its waiter is registered; its producer's
 * own bound or cancellation takes it off the queue.
 */
function dropOverBound(
  state: QueueState,
  queued: { readonly id: string; readonly waited: boolean },
): void {
  const excess = state.unacked.size - MAX_UNACKED_REQUESTS
  if (excess <= 0) {
    return
  }
  const unwaited = [...state.unacked.keys()].filter(
    (id) => !(state.waiters.has(id) || (queued.waited && id === queued.id)),
  )
  for (const id of unwaited.slice(0, excess)) {
    state.unacked.delete(id)
  }
}

/**
 * Queues one request and pushes it to the attached subscriber at once. A ui.refresh repeats the one
 * still unacked, so it coalesces instead of queueing again. Every refusal leaves the queue unchanged.
 * A `waited` request is one a producer is about to wait on, so the bound never drops it.
 */
function enqueue(state: QueueState, payload: HostRequestPayload, waited = false): EnqueueResult {
  if (state.closed) {
    return bridgeRefusal("closed", CLOSED_QUEUE_MESSAGE)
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
    const pending = pendingRefresh(state)
    if (pending !== undefined) {
      pending.again ||= pending.pushed
      return { ok: true, id: pending.id, status: "coalesced" }
    }
  }
  const request = { id: nextRequestId(), payload }
  state.unacked.set(request.id, request)
  dropOverBound(state, { id: request.id, waited })
  if (payload.kind === "ui.refresh") {
    state.refresh = { id: request.id, pushed: state.subscriber !== undefined, again: false }
  }
  state.subscriber?.push(request)
  return { ok: true, id: request.id, status: "queued" }
}

/** Queues `payload` and waits for the mod's reply to it; see {@link BridgeProducer.request}. */
function requestReply(
  state: QueueState,
  payload: HostRequestPayload,
  signal: AbortSignal,
): Promise<BridgeJson> {
  return new Promise<BridgeJson>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error(asRefusal("the request was cancelled before it was queued")))
      return
    }
    const accepted = enqueue(state, payload, true)
    if (!accepted.ok) {
      reject(new Error(asRefusal(accepted.message)))
      return
    }
    const { id } = accepted
    const cancel = (): void => {
      state.waiters.delete(id)
      detach(state, id)
      reject(new Error(asRefusal("the request was cancelled before the mod answered it")))
    }
    signal.addEventListener("abort", cancel, { once: true })
    state.waiters.set(id, {
      resolve: (answer) => {
        signal.removeEventListener("abort", cancel)
        resolve(answer)
      },
      reject: (error) => {
        signal.removeEventListener("abort", cancel)
        reject(error)
      },
    })
  })
}

/**
 * Attaches `subscriber` in place of the one attached before, which is told it was superseded, and
 * pushes it every request still unacked, in queue order. A closed queue ends it at once.
 *
 * @returns The detach, which leaves a newer subscriber in place.
 */
function subscribe(state: QueueState, subscriber: QueueSubscriber): () => void {
  if (state.closed) {
    subscriber.end("closed")
    return noop
  }
  const earlier = state.subscriber
  state.subscriber = subscriber
  earlier?.end("superseded")
  const refresh = pendingRefresh(state)
  if (refresh !== undefined) {
    refresh.pushed = true
  }
  for (const request of state.unacked.values()) {
    subscriber.push(request)
  }
  return () => {
    if (state.subscriber === subscriber) {
      state.subscriber = undefined
    }
  }
}

/**
 * Creates the bridge queue over the shared registry state. A closed state belongs to an unloaded
 * predecessor, so a successor in this process starts fresh.
 *
 * @returns The queue whose subscribe, reply, close and producer surface share the registered state.
 */
function createBridgeQueue(): BridgeProducer {
  const state = reloadSafeRegistry(BRIDGE_QUEUE_REGISTRY_NAME, createState)
  if (state.closed) {
    Object.assign(state, createState())
  }
  return {
    subscribe: (subscriber) => subscribe(state, subscriber),
    reply: (args) => answerReply(state, args),
    enqueue: (payload) => enqueue(state, payload),
    request: (payload, signal) => requestReply(state, payload, signal),
    close: () => {
      if (!state.closed) {
        closeState(state)
      }
      return Promise.resolve()
    },
  }
}

export type { BridgeProducer, EnqueueResult }
export { BRIDGE_QUEUE_REGISTRY_NAME, createBridgeQueue }
