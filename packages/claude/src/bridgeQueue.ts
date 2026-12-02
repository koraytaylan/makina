/**
 * Bridge queue of the Claude Code engine: host requests wait here until the mod
 * acks them with host_reply. Delivery is at-least-once: host_poll returns every
 * unacked item on each call, so a poll whose response was lost is answered again.
 * The main-session producer enqueues requests, wakes a held poll on each new one,
 * coalesces ui.refresh while one is unacked. The state lives in reloadSafeRegistry;
 * close() marks that shared state closed and discards its queued items.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { encodedByteLength } from "./bridgeGuards.ts"
import { pollAnswer } from "./bridgePoll.ts"
import {
  type BridgeJson,
  type BridgeRefusal,
  bridgeRefusal,
  type HostReplyResult,
  MAX_PAYLOAD_BYTES,
  type PollRequest,
  type ReplyRequest,
} from "./bridgeProtocol.ts"
import { poll } from "./bridgeQueuePoll.ts"
import { createState, deliverQueued, detach, type QueueState } from "./bridgeQueueState.ts"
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

/** Acks an unacked item and hands its payload to a waiting producer, or classifies an id that already left the queue. */
function settleReply(state: QueueState, { id, payload }: ReplyRequest): HostReplyResult {
  if (detach(state, id) !== undefined) {
    state.waiters.get(id)?.resolve(payload)
    state.waiters.delete(id)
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

/** Marks the state closed, resolves the held poll, refuses every waiting producer and discards the queued items. */
function closeState(state: QueueState): void {
  state.closed = true
  state.held?.settle(pollAnswer([], true))
  for (const waiter of state.waiters.values()) {
    waiter.reject(new Error(asRefusal(CLOSED_QUEUE_MESSAGE)))
  }
  state.waiters.clear()
  state.unacked.clear()
  state.settled.clear()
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
    const accepted = enqueue(state, payload)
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
  return {
    poll: (args: PollRequest, cancel: AbortSignal) => poll(state, args, cancel),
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
