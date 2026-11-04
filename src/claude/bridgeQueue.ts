/**
 * Bridge queue of the Claude Code engine: host requests wait here until the mod
 * acks them with host_reply. Delivery is at-least-once: host_poll returns every
 * unacked item on each call, so a poll whose response was lost is answered again.
 * The main-session producer enqueues requests, wakes a held poll on each new one,
 * coalesces ui.refresh while one is unacked. The state lives in reloadSafeRegistry;
 * close() marks that shared state closed and discards its queued items.
 */

import { reloadSafeRegistry } from "../hostRegistry.ts"
import { encodedByteLength } from "./bridgeGuards.ts"
import { pollAnswer } from "./bridgePoll.ts"
import {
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

/** Answers one host_reply: the refusal for a closed queue, otherwise the ack. */
function reply(state: QueueState, args: ReplyRequest): HostReplyResult {
  if (state.closed) {
    return bridgeRefusal("closed", "the connection to Claude Code is closed")
  }
  return settleReply(state, args.id)
}

/** Marks the state closed, resolves the held poll and discards the queued items. */
function closeState(state: QueueState): void {
  state.closed = true
  state.held?.settle(pollAnswer([], true))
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
    return bridgeRefusal("closed", "the connection to Claude Code is closed")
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
    reply: (args) => reply(state, args),
    status: (commands) => ({
      ok: true,
      queued: state.unacked.size,
      closed: state.closed,
      commands: [...commands],
    }),
    enqueue: (payload) => enqueue(state, payload),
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
