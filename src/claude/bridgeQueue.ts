/**
 * Bridge queue of the Claude Code engine: host requests wait here until the mod
 * acks them with host_reply. Delivery is at-least-once: host_poll returns every
 * unacked item on each call, so a poll whose response was lost is answered again.
 * The state lives in reloadSafeRegistry; close() marks that shared state closed.
 */

import { reloadSafeRegistry } from "../hostRegistry.ts"
import { HOST_REQUEST_TIMEOUT_MS } from "../sessions.ts"
import {
  type BridgeJson,
  bridgeRefusal,
  type HostReplyResult,
  type HostRequestKind,
  isBridgeJson,
  isHostRequestKind,
  isQueueId,
  isWithinPayloadBound,
  MAX_QUEUE_LENGTH,
} from "./bridgeProtocol.ts"
import { type PollArgs, poll } from "./bridgeQueuePoll.ts"
import {
  createState,
  deliverQueued,
  detach,
  type EnqueueTarget,
  type PendingItem,
  type QueueState,
  refusedError,
  type Waiter,
} from "./bridgeQueueState.ts"
import type { BridgeQueue } from "./contract.ts"

/** The arguments host_reply passes to the queue after parsing. */
interface ReplyArgs {
  readonly id: string
  readonly payload: unknown
}

/** One queue handle: the shared state plus this handle's enqueue timeout. */
interface QueueContext {
  readonly state: QueueState
  readonly timeoutMs: number
}

/** Drops one timed-out enqueuer; the item is cancelled once no enqueuer still waits on it. */
function expireWaiter(ctx: QueueContext, id: string, waiter: Waiter): void {
  const pending = ctx.state.unacked.get(id)
  const index = pending?.waiters.indexOf(waiter) ?? -1
  if (pending === undefined || index === -1) {
    return
  }
  pending.waiters.splice(index, 1)
  if (pending.waiters.length === 0) {
    detach(ctx.state, id, "cancelled")
  }
  waiter.reject(
    new Error(`host request ${pending.request.kind} timed out after ${ctx.timeoutMs} ms`),
  )
}

/** Registers one enqueuer on an item; its timer cancels only this enqueuer. */
function attachWaiter(
  ctx: QueueContext,
  id: string,
  pending: PendingItem,
  target: EnqueueTarget,
): void {
  const waiter: Waiter = {
    resolve: target.resolve,
    reject: target.reject,
    timer: setTimeout(() => expireWaiter(ctx, id, waiter), ctx.timeoutMs),
  }
  pending.waiters.push(waiter)
}

/** The undelivered unacked item a ui.refresh coalesces into; every other kind never coalesces. */
function coalescedItem(
  state: QueueState,
  kind: HostRequestKind,
): [string, PendingItem] | undefined {
  if (kind !== "ui.refresh") {
    return undefined
  }
  return [...state.unacked].find(
    (entry) => entry[1].request.kind === "ui.refresh" && !entry[1].delivered,
  )
}

/** Adds a request or coalesces a ui.refresh; the caller has already checked kind and payload. */
function admit(
  ctx: QueueContext,
  kind: HostRequestKind,
  payload: BridgeJson,
  target: EnqueueTarget,
): void {
  const { state } = ctx
  const coalesced = coalescedItem(state, kind)
  if (coalesced !== undefined) {
    const [id, pending] = coalesced
    pending.request = { ...pending.request, payload }
    attachWaiter(ctx, id, pending, target)
    return
  }
  if (state.unacked.size >= MAX_QUEUE_LENGTH) {
    target.reject(refusedError("queue-full"))
    return
  }
  state.sequence += 1
  const id = `${state.nonce}-${state.sequence}`
  const pending: PendingItem = {
    request: { id, kind, payload, enqueuedAt: Date.now() },
    waiters: [],
    delivered: false,
  }
  state.unacked.set(id, pending)
  attachWaiter(ctx, id, pending, target)
  state.held?.settle({ ok: true, items: deliverQueued(state), closed: false })
}

/** Enqueues one host request after refusing unknown kinds, invalid or oversize payloads, and a closed queue. */
function enqueue(ctx: QueueContext, kind: HostRequestKind, payload: unknown): Promise<unknown> {
  if (!isHostRequestKind(kind)) {
    return Promise.reject(refusedError("unknown-kind"))
  }
  if (!isBridgeJson(payload)) {
    return Promise.reject(refusedError("invalid-arguments"))
  }
  if (!isWithinPayloadBound(payload)) {
    return Promise.reject(refusedError("payload-too-large"))
  }
  if (ctx.state.closed) {
    return Promise.reject(refusedError("closed"))
  }
  return new Promise<unknown>((resolve, reject) => {
    admit(ctx, kind, payload, { resolve, reject })
  })
}

/** Acks an unacked item, or classifies an id that already left the queue. */
function settleReply(state: QueueState, id: string, payload: BridgeJson): HostReplyResult {
  const pending = detach(state, id, "acked")
  if (pending !== undefined) {
    for (const waiter of pending.waiters) {
      waiter.resolve(payload)
    }
    return { ok: true, id, status: "acked" }
  }
  const outcome = state.settled.get(id)
  if (outcome === "acked") {
    return { ok: true, id, status: "already-acked" }
  }
  if (outcome === "cancelled") {
    return bridgeRefusal("cancelled", "the request was cancelled")
  }
  return bridgeRefusal("unknown-id", "no queued request has this id")
}

/** Answers one host_reply: refusals for bad arguments or a closed queue, otherwise the ack. */
function reply(state: QueueState, args: ReplyArgs): HostReplyResult {
  if (!isQueueId(args.id)) {
    return bridgeRefusal("invalid-arguments", "id is not a queue id")
  }
  if (!isBridgeJson(args.payload)) {
    return bridgeRefusal("invalid-arguments", "payload is not a bridge JSON value")
  }
  if (!isWithinPayloadBound(args.payload)) {
    return bridgeRefusal("payload-too-large", "reply payload exceeds the bridge bound")
  }
  if (state.closed) {
    return bridgeRefusal("closed", "the bridge is closed")
  }
  return settleReply(state, args.id, args.payload)
}

/** Marks the state closed, resolves the held poll and rejects every unacked enqueuer. */
function closeState(state: QueueState): void {
  state.closed = true
  state.held?.settle({ ok: true, items: [], closed: true })
  const pendingItems = [...state.unacked.values()]
  state.unacked.clear()
  state.settled.clear()
  for (const pending of pendingItems) {
    for (const waiter of pending.waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(refusedError("closed"))
    }
  }
}

/** Test seam: how long an enqueuer waits for its reply before the item is cancelled. */
export interface BridgeQueueOptions {
  readonly timeoutMs?: number
}

/**
 * Creates the bridge queue over the shared registry state. The boot nonce comes
 * from `random` only when no live state exists, so one process keeps one id space.
 *
 * @param random Produces the boot nonce (alphanumeric, at most 64 characters).
 * @param options Test seam for the enqueue timeout; defaults to HOST_REQUEST_TIMEOUT_MS.
 * @returns The queue whose poll, reply and close share the registered state.
 */
export function createBridgeQueue(
  random: () => string,
  options: BridgeQueueOptions = {},
): BridgeQueue {
  const state = reloadSafeRegistry(BRIDGE_QUEUE_REGISTRY_NAME, () => createState(random))
  // A closed state belongs to an unloaded predecessor; a successor in this process starts fresh.
  if (state.closed) {
    Object.assign(state, createState(random))
  }
  const ctx: QueueContext = { state, timeoutMs: options.timeoutMs ?? HOST_REQUEST_TIMEOUT_MS }
  return {
    enqueue: (kind, payload) => enqueue(ctx, kind, payload),
    poll: (args: PollArgs) => poll(state, args),
    reply: (args) => reply(state, args),
    status: (commands) => ({
      ok: true,
      queued: state.unacked.size,
      closed: state.closed,
      commands: [...commands],
    }),
    close: () => {
      if (!state.closed) {
        closeState(state)
      }
      return Promise.resolve()
    },
  }
}

/** Registry name of the bridge queue state; tests reach it through registryKey, never a re-spelled symbol. */
export const BRIDGE_QUEUE_REGISTRY_NAME = "claude-bridge-queue"
