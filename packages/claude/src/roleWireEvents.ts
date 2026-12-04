/**
 * The events of the role wire: a role turn's reply and end, which the mod posts on host_role_event. A reply can far
 * outgrow one bridge payload, so it crosses as numbered parts the engine joins. It imports only pure modules, so the
 * mod can load it.
 */

import { hasExactKeys, isNonNegativeSafeInteger, isPlainJsonObject } from "../../core/src/record.ts"
import { isBoundedNonEmptyString } from "./bridgeGuards.ts"
import { MAX_PAYLOAD_BYTES } from "./bridgeProtocol.ts"
import { isAgentId, isPositiveCount, isRolePath, isRoleText } from "./roleWire.ts"

/** Longest turn id a turn end carries. */
const MAX_TURN_ID_LENGTH = 128
/** Reserve for the event around a reply part's text. */
const ROLE_EVENT_ENVELOPE_BYTES = 512
/** Most bytes one UTF-16 code unit takes in JSON text: a control character or a lone surrogate, as `\uXXXX`. */
const MAX_JSON_BYTES_PER_UNIT = 6
/** Code units of a reply one part carries: whatever they hold, its JSON fits one bridge payload. */
const ROLE_REPLY_PART_UNITS = Math.floor(
  (MAX_PAYLOAD_BYTES - ROLE_EVENT_ENVELOPE_BYTES) / MAX_JSON_BYTES_PER_UNIT,
)
/** Longest reply, in code units, the engine joins; a longer one is refused whole, never cut. */
const MAX_ROLE_REPLY_UNITS = 4_194_304
/** Most parts a reply within the bound can take, each one possibly one unit short to keep a surrogate pair whole. */
const MAX_ROLE_REPLY_PARTS = Math.ceil(MAX_ROLE_REPLY_UNITS / (ROLE_REPLY_PART_UNITS - 1))

/** Lowest and highest code unit of a UTF-16 high surrogate. */
const HIGH_SURROGATE_FIRST = 0xd8_00
const HIGH_SURROGATE_LAST = 0xdb_ff

/** Why a turn ended, in Claude Code's words. */
const TURN_END_REASONS = ["answer", "aborted", "refusal", "error"] as const
type TurnEndReason = (typeof TURN_END_REASONS)[number]

const USAGE_COUNTS = ["input", "output", "cacheRead", "cacheWrite"] as const

/** The token counts and answering model of one role turn. */
interface RoleTurnUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly model: string
}

/** One numbered piece of a role turn's reply. */
interface RoleReplyPart {
  readonly kind: "part"
  readonly admissionId: string
  readonly index: number
  readonly total: number
  readonly text: string
}

/**
 * How a role agent's turn ended, after its reply's parts. `admissionId` is null for a turn no admission opened; the
 * engine records that turn and takes no reply from it. `units` is the reply's length, which proves the parts whole;
 * `unread` says why the mod could not read the reply at all. `transcript` names the agent's transcript, which the
 * engine copies into its journal; on a turn an API error ended it is the one place that tells a provider's answer
 * from a lost connection.
 */
interface RoleTurnEnd {
  readonly kind: "end"
  readonly admissionId: string | null
  readonly agentId: string
  readonly turnId: string
  readonly reason: TurnEndReason
  readonly units: number
  readonly usage: RoleTurnUsage | null
  readonly unread: string | null
  readonly transcript: string | null
}

/** One event the mod posts on host_role_event. */
type RoleWireEvent = RoleReplyPart | RoleTurnEnd

/** Whether a value is a turn's usage: the four counts and the model, exactly. */
function isTurnUsage(value: unknown): value is RoleTurnUsage {
  return (
    isPlainJsonObject(value) &&
    hasExactKeys(value, [...USAGE_COUNTS, "model"]) &&
    USAGE_COUNTS.every((count) => isNonNegativeSafeInteger(value[count])) &&
    isRoleText(value.model)
  )
}

/** Whether a record is a reply part with exactly its fields, numbered within its total. */
function isReplyPart(value: Record<string, unknown>): boolean {
  const { index, total, text } = value
  return (
    hasExactKeys(value, ["kind", "admissionId", "index", "total", "text"]) &&
    isRoleText(value.admissionId) &&
    isNonNegativeSafeInteger(index) &&
    isPositiveCount(total) &&
    index < total &&
    total <= MAX_ROLE_REPLY_PARTS &&
    typeof text === "string" &&
    text.length <= ROLE_REPLY_PART_UNITS
  )
}

/** Whether a record is a turn end with exactly its fields. */
function isTurnEnd(value: Record<string, unknown>): boolean {
  return (
    hasExactKeys(value, [
      "kind",
      "admissionId",
      "agentId",
      "turnId",
      "reason",
      "units",
      "usage",
      "unread",
      "transcript",
    ]) &&
    (value.admissionId === null || isRoleText(value.admissionId)) &&
    isAgentId(value.agentId) &&
    isBoundedNonEmptyString(value.turnId, MAX_TURN_ID_LENGTH) &&
    TURN_END_REASONS.some((reason) => reason === value.reason) &&
    isNonNegativeSafeInteger(value.units) &&
    (value.usage === null || isTurnUsage(value.usage)) &&
    (value.unread === null || typeof value.unread === "string") &&
    (value.transcript === null || isRolePath(value.transcript))
  )
}

/** Whether a value is one role event with exactly the fields of its kind. */
function isRoleWireEvent(value: unknown): value is RoleWireEvent {
  if (!isPlainJsonObject(value)) {
    return false
  }
  if (value.kind === "part") {
    return isReplyPart(value)
  }
  return value.kind === "end" && isTurnEnd(value)
}

/** Whether a code unit opens a surrogate pair. */
function isHighSurrogate(unit: number): boolean {
  return unit >= HIGH_SURROGATE_FIRST && unit <= HIGH_SURROGATE_LAST
}

/**
 * Splits a reply into the parts that cross the bridge: joined in order they are its exact text, since a verdict must
 * reach the shared parsers byte for byte, and no part splits a surrogate pair. An empty reply has no parts.
 */
function replyParts(text: string): readonly string[] {
  const parts: string[] = []
  let start = 0
  while (start < text.length) {
    let end = Math.min(start + ROLE_REPLY_PART_UNITS, text.length)
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) {
      end -= 1
    }
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}

export type { RoleReplyPart, RoleTurnEnd, RoleTurnUsage, RoleWireEvent, TurnEndReason }
export {
  isRoleWireEvent,
  MAX_ROLE_REPLY_PARTS,
  MAX_ROLE_REPLY_UNITS,
  ROLE_REPLY_PART_UNITS,
  replyParts,
}
