/**
 * The engine's end of the role wire. A role request goes through the bridge queue and comes back as the mod's reply
 * to it, so the at-least-once delivery that applies a request once also carries its answer. A role turn's end comes
 * the other way, as host_role_event parts the channel joins under a named bound: a reply with a gap, or one over the
 * bound, reaches the engine as a failed read, never as a shorter reply.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import { bridgeRefusal, type HostRoleEventResult } from "./bridgeProtocol.ts"
import type { BridgeProducer } from "./bridgeQueue.ts"
import type { RoleRequestPayload } from "./roleWire.ts"
import { parseRoleAnswer, type RoleAnswer } from "./roleWireAnswers.ts"
import {
  MAX_ROLE_REPLY_UNITS,
  type RoleReplyPart,
  type RoleTurnEnd,
  type RoleTurnUsage,
  type RoleWireEvent,
  type TurnEndReason,
} from "./roleWireEvents.ts"
import { forgetOldestSettled } from "./settledIds.ts"

/** Replies one channel joins at once; past it the oldest is dropped, which its turn end then reports as a gap. */
const MAX_OPEN_ROLE_REPLIES = 64

/** A reply being joined: its numbered parts so far, and their length. */
interface OpenReply {
  readonly total: number
  readonly parts: Map<number, string>
  units: number
}

/** A role turn as it reached the engine, its reply whole or the reason it could not be read. */
interface RoleTurn {
  /** Null for a turn no admission opened, which brings no reply. */
  readonly admissionId: string | null
  readonly agentId: string
  readonly turnId: string
  readonly reason: TurnEndReason
  readonly usage: RoleTurnUsage | null
  readonly text: string
  /** Why the reply was not read; its `text` is then empty. */
  readonly failure: string | undefined
  /** The agent's transcript, on a turn an API error ended and the mod knows its path. */
  readonly transcript: string | null
}

/** The engine's calls on the wire. */
interface RoleChannel {
  /** Queues one role request and resolves with the mod's answer; an answer of no known shape rejects as a refusal. */
  readonly request: (payload: RoleRequestPayload, signal: AbortSignal) => Promise<RoleAnswer>
  /** Takes one event from host_role_event. */
  readonly receive: (event: RoleWireEvent) => HostRoleEventResult
}

/** Adds one part to its open reply; a part that contradicts it is the refusal text, and nothing is kept of it. */
function addPart(replies: Map<string, OpenReply>, part: RoleReplyPart): string | undefined {
  const open = replies.get(part.admissionId) ?? {
    total: part.total,
    parts: new Map<number, string>(),
    units: 0,
  }
  const held = open.parts.get(part.index)
  if (open.total !== part.total || (held !== undefined && held !== part.text)) {
    replies.delete(part.admissionId)
    return `reply of admission ${part.admissionId} contradicts its earlier parts`
  }
  if (held === undefined) {
    open.parts.set(part.index, part.text)
    open.units += part.text.length
  }
  replies.set(part.admissionId, open)
  const [oldest] = replies.keys()
  if (replies.size > MAX_OPEN_ROLE_REPLIES && oldest !== undefined) {
    replies.delete(oldest)
  }
  return undefined
}

/** The joined text of `open`, or why it cannot stand for the turn's reply. */
function joinedReply(
  end: RoleTurnEnd,
  open: OpenReply | undefined,
): { readonly text: string } | { readonly failure: string } {
  if (end.units > MAX_ROLE_REPLY_UNITS) {
    return { failure: `the reply of ${end.units} units exceeds ${MAX_ROLE_REPLY_UNITS}` }
  }
  const parts = Array.from({ length: open?.total ?? 0 }, (_, index) => open?.parts.get(index))
  if (parts.includes(undefined) || (open?.units ?? 0) !== end.units) {
    return { failure: `the reply of ${end.units} units arrived with a gap` }
  }
  return { text: parts.join("") }
}

/** The turn a turn end closes: its reply joined, or the failure that replaces it. */
function settledTurn(end: RoleTurnEnd, open: OpenReply | undefined): RoleTurn {
  const { admissionId, agentId, turnId, reason, usage, transcript } = end
  const turn = { admissionId, agentId, turnId, reason, usage, transcript }
  if (end.unread !== null) {
    return { ...turn, text: "", failure: end.unread }
  }
  const joined = joinedReply(end, open)
  if ("failure" in joined) {
    return { ...turn, text: "", failure: joined.failure }
  }
  return { ...turn, text: joined.text, failure: undefined }
}

/** Creates the channel over the bridge queue; every settled turn goes to `onTurn`, a repeated turn end once. */
function createRoleChannel(
  queue: Pick<BridgeProducer, "request">,
  onTurn: (turn: RoleTurn) => void,
): RoleChannel {
  const replies = new Map<string, OpenReply>()
  const settled = new Set<string>()
  const receiveEnd = (end: RoleTurnEnd): HostRoleEventResult => {
    if (end.admissionId !== null && settled.has(end.admissionId)) {
      return { ok: true }
    }
    let open: OpenReply | undefined
    if (end.admissionId !== null) {
      open = replies.get(end.admissionId)
      replies.delete(end.admissionId)
      settled.add(end.admissionId)
      forgetOldestSettled(settled)
    }
    const turn = settledTurn(end, open)
    onTurn(turn)
    if (turn.failure !== undefined) {
      return bridgeRefusal("invalid-arguments", asRefusal(turn.failure))
    }
    return { ok: true }
  }
  return {
    request: async (payload, signal) => {
      const answer = parseRoleAnswer(await queue.request(payload, signal))
      if (answer === undefined) {
        throw new Error(asRefusal(`the answer to ${payload.kind} is not one the wire knows`))
      }
      return answer
    },
    receive: (event) => {
      if (event.kind === "end") {
        return receiveEnd(event)
      }
      if (settled.has(event.admissionId)) {
        return { ok: true }
      }
      const contradiction = addPart(replies, event)
      if (contradiction !== undefined) {
        return bridgeRefusal("invalid-arguments", asRefusal(contradiction))
      }
      return { ok: true }
    },
  }
}

export type { RoleChannel, RoleTurn }
export { createRoleChannel, MAX_OPEN_ROLE_REPLIES }
