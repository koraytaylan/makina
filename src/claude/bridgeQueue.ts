/**
 * Bridge queue of the Claude Code engine: host requests wait here until the mod
 * acks them with host_reply. Delivery is at-least-once: host_poll returns every
 * unacked item on each call, so a poll whose response was lost is answered again.
 * The state lives in reloadSafeRegistry; close() marks that shared state closed.
 * Phase 2 has no producer, so the queue stays empty until the Phase 4 Notifier adds one.
 */

import { reloadSafeRegistry } from "../hostRegistry.ts"
import {
  bridgeRefusal,
  type HostReplyResult,
  isBridgeJson,
  isQueueId,
  isWithinPayloadBound,
  pollAnswer,
} from "./bridgeProtocol.ts"
import { type PollArgs, poll } from "./bridgeQueuePoll.ts"
import { createState, detach, type QueueState } from "./bridgeQueueState.ts"
import type { BridgeQueue } from "./contract.ts"

/** The arguments host_reply passes to the queue after parsing. */
interface ReplyArgs {
  readonly id: string
  readonly payload: unknown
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
  return settleReply(state, args.id)
}

/** Marks the state closed, resolves the held poll and discards the queued items. */
function closeState(state: QueueState): void {
  state.closed = true
  state.held?.settle(pollAnswer([], true))
  state.unacked.clear()
  state.settled.clear()
}

/**
 * Creates the bridge queue over the shared registry state. A closed state belongs to an unloaded
 * predecessor, so a successor in this process starts fresh.
 *
 * @returns The queue whose poll, reply and close share the registered state.
 */
export function createBridgeQueue(): BridgeQueue {
  const state = reloadSafeRegistry(BRIDGE_QUEUE_REGISTRY_NAME, createState)
  if (state.closed) {
    Object.assign(state, createState())
  }
  return {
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
