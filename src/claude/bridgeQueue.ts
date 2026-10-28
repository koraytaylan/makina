/**
 * Bridge queue of the Claude Code engine: host requests wait here until the mod
 * acks them with host_reply. Delivery is at-least-once: host_poll returns every
 * unacked item on each call, so a poll whose response was lost is answered again.
 * The state lives in reloadSafeRegistry; close() marks that shared state closed.
 */

import { asRefusal } from "../errorMessage.ts"
import { reloadSafeRegistry } from "../hostRegistry.ts"
import { HOST_REQUEST_TIMEOUT_MS } from "../sessions.ts"
import {
  type BridgeJson,
  type BridgeRefusalReason,
  HOST_REQUEST_ID_PATTERN,
  type HostPollResult,
  type HostReplyResult,
  type HostRequest,
  type HostRequestKind,
  isBridgeJson,
  isHostRequestKind,
  isValidPollWaitMs,
  MAX_LOOP_ID_LENGTH,
  MAX_PAYLOAD_BYTES,
  MAX_POLL_ITEMS,
  MAX_QUEUE_LENGTH,
  MAX_SETTLED_IDS,
  payloadByteLength,
} from "./bridgeProtocol.ts"
import type { BridgeQueue } from "./contract.ts"

const BRIDGE_QUEUE_REGISTRY_NAME = "claude-bridge-queue"

type SettledOutcome = "acked" | "cancelled"
type Refusal = Extract<HostReplyResult, { readonly ok: false }>

interface PollArgs {
  readonly waitMs: number
  readonly loopId: string
}

interface ReplyArgs {
  readonly id: string
  readonly payload: unknown
}

/** Resolve and reject callbacks of one enqueue promise. */
interface EnqueueTarget {
  readonly resolve: (payload: unknown) => void
  readonly reject: (error: Error) => void
}

interface Waiter extends EnqueueTarget {
  readonly timer: ReturnType<typeof setTimeout>
}

/** One unacked item and every enqueuer that shares it (ui.refresh coalesces). */
interface PendingItem {
  request: HostRequest
  readonly waiters: Waiter[]
}

interface HeldPoll {
  readonly settle: (result: HostPollResult) => void
}

/** Process-wide queue state, registered once so a reloaded module reuses it. */
interface QueueState {
  readonly nonce: string
  sequence: number
  closed: boolean
  readonly unacked: Map<string, PendingItem>
  readonly settled: Map<string, SettledOutcome>
  held: HeldPoll | undefined
}

/** One queue handle: the shared state plus this handle's enqueue timeout. */
interface QueueContext {
  readonly state: QueueState
  readonly timeoutMs: number
}

/** A refusal rejection, classified by its `refused:` reason through the errorMessage helpers. */
function refused(reason: BridgeRefusalReason): Error {
  return new Error(asRefusal(reason))
}

function refusal(reason: BridgeRefusalReason, message: string): Refusal {
  return { ok: false, reason, message }
}

function createState(random: () => string): QueueState {
  const nonce = random()
  if (!HOST_REQUEST_ID_PATTERN.test(`${nonce}-1`)) {
    throw new Error("bridge boot nonce must be 1-64 ASCII alphanumerics")
  }
  return {
    nonce,
    sequence: 0,
    closed: false,
    unacked: new Map(),
    settled: new Map(),
    held: undefined,
  }
}

function remember(state: QueueState, id: string, outcome: SettledOutcome): void {
  state.settled.set(id, outcome)
  if (state.settled.size > MAX_SETTLED_IDS) {
    const oldest = state.settled.keys().next()
    if (oldest.done !== true) {
      state.settled.delete(oldest.value)
    }
  }
}

function snapshot(state: QueueState): readonly HostRequest[] {
  return [...state.unacked.values()].slice(0, MAX_POLL_ITEMS).map((pending) => pending.request)
}

/** Removes an item, records its outcome and clears its waiters' timers. */
function detach(state: QueueState, id: string, outcome: SettledOutcome): PendingItem | undefined {
  const pending = state.unacked.get(id)
  if (pending === undefined) {
    return undefined
  }
  state.unacked.delete(id)
  remember(state, id, outcome)
  for (const waiter of pending.waiters) {
    clearTimeout(waiter.timer)
  }
  return pending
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

function attachWaiter(ctx: QueueContext, id: string, pending: PendingItem, target: EnqueueTarget) {
  const waiter: Waiter = {
    resolve: target.resolve,
    reject: target.reject,
    timer: setTimeout(() => expireWaiter(ctx, id, waiter), ctx.timeoutMs),
  }
  pending.waiters.push(waiter)
}

/** The unacked item a ui.refresh coalesces into; every other kind never coalesces. */
function coalescedItem(
  state: QueueState,
  kind: HostRequestKind,
): [string, PendingItem] | undefined {
  if (kind !== "ui.refresh") {
    return undefined
  }
  return [...state.unacked].find((entry) => entry[1].request.kind === "ui.refresh")
}

/** Adds a request or coalesces a ui.refresh; the caller has already checked kind and payload. */
function admit(
  ctx: QueueContext,
  kind: HostRequestKind,
  payload: BridgeJson,
  target: EnqueueTarget,
) {
  const { state } = ctx
  const coalesced = coalescedItem(state, kind)
  if (coalesced !== undefined) {
    const [id, pending] = coalesced
    pending.request = { ...pending.request, payload }
    attachWaiter(ctx, id, pending, target)
    return
  }
  if (state.unacked.size >= MAX_QUEUE_LENGTH) {
    target.reject(refused("queue-full"))
    return
  }
  state.sequence += 1
  const id = `${state.nonce}-${state.sequence}`
  const pending: PendingItem = {
    request: { id, kind, payload, enqueuedAt: Date.now() },
    waiters: [],
  }
  state.unacked.set(id, pending)
  attachWaiter(ctx, id, pending, target)
  state.held?.settle({ ok: true, items: snapshot(state), closed: false })
}

function enqueue(ctx: QueueContext, kind: HostRequestKind, payload: unknown): Promise<unknown> {
  if (!isHostRequestKind(kind)) {
    return Promise.reject(refused("unknown-kind"))
  }
  if (!isBridgeJson(payload)) {
    return Promise.reject(refused("invalid-arguments"))
  }
  if (payloadByteLength(payload) > MAX_PAYLOAD_BYTES) {
    return Promise.reject(refused("payload-too-large"))
  }
  if (ctx.state.closed) {
    return Promise.reject(refused("closed"))
  }
  return new Promise<unknown>((resolve, reject) => {
    admit(ctx, kind, payload, { resolve, reject })
  })
}

/** Holds a poll until an item arrives, its wait elapses, or a newer poll or close settles it. */
function holdPoll(state: QueueState, waitMs: number): Promise<HostPollResult> {
  return new Promise<HostPollResult>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const held: HeldPoll = {
      settle: (result) => {
        clearTimeout(timer)
        if (state.held === held) {
          state.held = undefined
        }
        resolve(result)
      },
    }
    timer = setTimeout(
      () => held.settle({ ok: true, items: snapshot(state), closed: false }),
      waitMs,
    )
    state.held = held
  })
}

function poll(state: QueueState, args: PollArgs): Promise<HostPollResult> {
  if (!isValidPollWaitMs(args.waitMs)) {
    return Promise.resolve(refusal("invalid-arguments", "waitMs is outside the poll range"))
  }
  if (
    typeof args.loopId !== "string" ||
    args.loopId.length === 0 ||
    args.loopId.length > MAX_LOOP_ID_LENGTH
  ) {
    return Promise.resolve(refusal("invalid-arguments", "loopId is missing or too long"))
  }
  if (state.closed) {
    return Promise.resolve({ ok: true, items: [], closed: true })
  }
  state.held?.settle({ ok: true, items: [], closed: false, superseded: true })
  const items = snapshot(state)
  if (items.length > 0 || args.waitMs === 0) {
    return Promise.resolve({ ok: true, items, closed: false })
  }
  return holdPoll(state, args.waitMs)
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
    return refusal("cancelled", "the request was cancelled")
  }
  return refusal("unknown-id", "no queued request has this id")
}

function reply(state: QueueState, args: ReplyArgs): HostReplyResult {
  if (typeof args.id !== "string" || !HOST_REQUEST_ID_PATTERN.test(args.id)) {
    return refusal("invalid-arguments", "id is not a queue id")
  }
  if (!isBridgeJson(args.payload)) {
    return refusal("invalid-arguments", "payload is not a bridge JSON value")
  }
  if (payloadByteLength(args.payload) > MAX_PAYLOAD_BYTES) {
    return refusal("payload-too-large", "reply payload exceeds the bridge bound")
  }
  if (state.closed) {
    return refusal("closed", "the bridge is closed")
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
      waiter.reject(refused("closed"))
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
  const ctx: QueueContext = { state, timeoutMs: options.timeoutMs ?? HOST_REQUEST_TIMEOUT_MS }
  return {
    enqueue: (kind, payload) => enqueue(ctx, kind, payload),
    poll: (args) => poll(state, args),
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
