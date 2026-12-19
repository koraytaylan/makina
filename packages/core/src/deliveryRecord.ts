/** The delivery record a run in review keeps in its checkpoint, and its fail-closed validator. */

import { MAX_ANSWERED_IDS } from "./feedbackBatch.ts"
import { OBJECT_ID_PATTERN } from "./gitRepository.ts"
import { isNonNegativeSafeInteger, isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { urlInsecurity } from "./serviceUrl.ts"
import { DIGEST_PATTERN } from "./sha256.ts"
import { FORGE_KINDS, type ForgeKind } from "./types.ts"

/** The request a finished plan was delivered as, kept so its merge, closing or review can be followed. */
interface DeliveryRecord {
  forge: ForgeKind
  /** Digest of the resolved forge repository and both Git destinations. Absent on legacy records. */
  destination?: string
  /** The request's number on its forge. */
  number: number
  url: string
  /** The branch on the remote that the plan's head was pushed to. */
  branch: string
  /** The commit makina last pushed as the request's head. */
  head: string
  /** Past the review feedback already handled; absent until some was read. */
  feedbackCursor?: string
  /** Already answered notes while more remain at the same cursor. */
  answered?: readonly string[]
  boundary?: readonly string[] | undefined
  /** Feedback rounds this request has spent. */
  rounds: number
  /** Last exhausted review limit the forge confirmed it received a notice for. */
  notifiedReviewLimit?: number
  /**
   * The ids of the notes makina posted on the request, as its forge answered them, oldest first.
   * A feedback read leaves them out: a posted text carries nothing that tells it from a person's.
   * Absent until one is posted; the newest {@link MAX_POSTED_NOTES} are kept.
   */
  posted?: string[]
  /** The feedback round under way, from its start until its outcome is saved. */
  round?: FeedbackRoundRecord
  /**
   * Whether the request's close without a merge was seen, and so told, when makina last looked:
   * false as every delivery writes it, true once a look, a start of the stopped run or a delivery
   * stopped the run on it, and false again once one of them found the request merged after all.
   * Only while it says true does a delivery open a new request in place of the closed one, and only
   * for a person who names the plan: no mode resumes a stopped run whose record says true. Absent
   * in a record an older version wrote, which counts as not yet seen.
   */
  closed?: boolean
  /**
   * A stopped feedback round, including a refused gate or push, waits for a named resume.
   * That resume enters the round directly and modes leave it for a person.
   */
  feedbackStopped?: true
}

/**
 * A feedback round under way. `kept` is the one commit of the plan branch the round may keep: the
 * delivered head until independent review accepts a correction, then that correction, then the
 * head the final plan gates passed on (`gated`). A run that finds the record returns the plan
 * branch to `kept` before anything else, so no unreviewed or ungated work of the round survives.
 */
interface FeedbackRoundRecord {
  /** The cursor of the feedback the round answers, which the delivery record takes once it is pushed. */
  cursor?: string
  answered?: readonly string[]
  boundary?: readonly string[] | undefined
  kept: string
  gated?: true
  /** Whether a substantive final gate judged the kept answer. Absent on older rounds. */
  combinedTreeProof?: boolean
}

/** Cap on the posted notes a record names; the oldest are dropped first. */
const MAX_POSTED_NOTES = 64

/** The checkpoint field that holds the record, as its issues name it. */
const DELIVERY_FIELD = "delivery"

const FORGE_KIND_SET: ReadonlySet<string> = new Set(FORGE_KINDS)

/** Whether `value` is a string with at least one character. */
function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== ""
}

/** One required field: its key, its check and what a failed check says of the value. */
interface RequiredField {
  readonly key: keyof DeliveryRecord
  readonly valid: (value: unknown) => boolean
  readonly expected: string
}

const REQUIRED_FIELDS: readonly RequiredField[] = [
  {
    key: "forge",
    valid: (value) => typeof value === "string" && FORGE_KIND_SET.has(value),
    expected: `one of ${FORGE_KINDS.join(", ")}`,
  },
  { key: "number", valid: isPositiveSafeInteger, expected: "a whole number of at least 1" },
  { key: "url", valid: nonEmptyString, expected: "a non-empty string" },
  { key: "branch", valid: nonEmptyString, expected: "a non-empty string" },
  {
    key: "head",
    valid: (value) => typeof value === "string" && OBJECT_ID_PATTERN.test(value),
    expected: "a full Git object id",
  },
  { key: "rounds", valid: isNonNegativeSafeInteger, expected: "a whole number of at least 0" },
]

const OPTIONAL_KEYS: readonly (keyof DeliveryRecord)[] = [
  "destination",
  "feedbackCursor",
  "answered",
  "boundary",
  "round",
  "posted",
  "closed",
  "feedbackStopped",
  "notifiedReviewLimit",
]

/** The keys a {@link FeedbackRoundRecord} may hold. */
const ROUND_KEYS: ReadonlySet<string> = new Set([
  "boundary",
  "answered",
  "cursor",
  "kept",
  "gated",
  "combinedTreeProof",
])

const KNOWN_KEYS: ReadonlySet<string> = new Set([
  ...REQUIRED_FIELDS.map((field) => field.key),
  ...OPTIONAL_KEYS,
])

/** Why a required field of `record` is missing or malformed, or undefined when every one is sound. */
function requiredFieldIssue(record: Record<string, unknown>): string | undefined {
  for (const field of REQUIRED_FIELDS) {
    const value = record[field.key]
    if (value === undefined) {
      return `${DELIVERY_FIELD}.${field.key} is missing`
    }
    if (!field.valid(value)) {
      return `${DELIVERY_FIELD}.${field.key} is not ${field.expected}`
    }
  }
  return undefined
}

/** Why the record's URL could not be followed without sending a token in clear text, or undefined. */
function urlIssue(url: string): string | undefined {
  const insecurity = urlInsecurity(url)
  if (insecurity === undefined) {
    return undefined
  }
  return `${DELIVERY_FIELD}.url ${insecurity}`
}

/** Why the record of the round under way is unsound, or undefined when it is sound or absent. */
function roundIssue(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined
  }
  const field = `${DELIVERY_FIELD}.round`
  if (!isPlainRecord(value)) {
    return `${field} is not an object`
  }
  const unknownKey = Object.keys(value).find((key) => !ROUND_KEYS.has(key))
  if (unknownKey !== undefined) {
    return `${field} has the unknown key ${JSON.stringify(unknownKey)}`
  }
  if (!(typeof value.kept === "string" && OBJECT_ID_PATTERN.test(value.kept))) {
    return `${field}.kept is not a full Git object id`
  }
  if (value.cursor !== undefined && !nonEmptyString(value.cursor)) {
    return `${field}.cursor is not a non-empty string`
  }
  if (value.gated !== undefined && value.gated !== true) {
    return `${field}.gated is not true`
  }
  if (
    value.combinedTreeProof !== undefined &&
    (value.gated !== true || typeof value.combinedTreeProof !== "boolean")
  ) {
    return `${field}.combinedTreeProof needs a gated answer and a boolean`
  }
  return (
    feedbackIdsIssue(value.answered, `${field}.answered`) ??
    boundaryIssue(value.boundary, value.cursor, field)
  )
}

const MAX_FEEDBACK_ID_LENGTH = 80

function boundaryIssue(value: unknown, cursor: unknown, field: string): string | undefined {
  if (value !== undefined && cursor === undefined) {
    return `${field}.boundary needs a cursor`
  }
  return feedbackIdsIssue(value, `${field}.boundary`)
}

function feedbackIdsIssue(value: unknown, field: string): string | undefined {
  if (
    value !== undefined &&
    !(
      Array.isArray(value) &&
      value.length > 0 &&
      value.length <= MAX_ANSWERED_IDS &&
      value.every((id) => nonEmptyString(id) && id.length <= MAX_FEEDBACK_ID_LENGTH) &&
      new Set(value).size === value.length
    )
  ) {
    return `${field} must be a bounded list of distinct note IDs`
  }
}

/** Why the ids of the posted notes are unsound, or undefined when they are sound or absent. */
function postedIssue(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined
  }
  const field = `${DELIVERY_FIELD}.posted`
  if (!Array.isArray(value)) {
    return `${field} is not a list`
  }
  if (value.length > MAX_POSTED_NOTES) {
    return `${field} names more than ${MAX_POSTED_NOTES} notes`
  }
  if (!value.every(nonEmptyString)) {
    return `${field} names a note by something other than a non-empty string`
  }
  return undefined
}

/** Record that makina posted the note `id` on the request, keeping the newest {@link MAX_POSTED_NOTES}. */
function rememberPosted(delivery: DeliveryRecord, id: string): void {
  delivery.posted = [...(delivery.posted ?? []), id].slice(-MAX_POSTED_NOTES)
}

/** Recheck a look against the record read under the lock. Request numbers are local to a destination. */
function sameRequest(
  current: DeliveryRecord | undefined,
  looked: DeliveryRecord,
): current is DeliveryRecord {
  return (
    current?.number === looked.number &&
    current.forge === looked.forge &&
    looked.destination !== undefined &&
    current.destination === looked.destination
  )
}

/**
 * Why `value` is not a sound {@link DeliveryRecord}, naming the field and what is wrong with it,
 * or undefined when it is one: every required field with its type, no unknown key, and a URL that
 * is https, or http to a loopback host.
 */
function deliveryRecordIssue(value: unknown): string | undefined {
  if (!isPlainRecord(value)) {
    return `${DELIVERY_FIELD} is not an object`
  }
  const unknownKey = Object.keys(value).find((key) => !KNOWN_KEYS.has(key))
  if (unknownKey !== undefined) {
    return `${DELIVERY_FIELD} has the unknown key ${JSON.stringify(unknownKey)}`
  }
  const required = requiredFieldIssue(value)
  if (required !== undefined) {
    return required
  }
  if (
    value.destination !== undefined &&
    !(typeof value.destination === "string" && DIGEST_PATTERN.test(value.destination))
  ) {
    return `${DELIVERY_FIELD}.destination is not a SHA-256 digest`
  }
  if (value.feedbackCursor !== undefined && !nonEmptyString(value.feedbackCursor)) {
    return `${DELIVERY_FIELD}.feedbackCursor is not a non-empty string`
  }
  if (value.closed !== undefined && typeof value.closed !== "boolean") {
    return `${DELIVERY_FIELD}.closed is not true or false`
  }
  if (value.feedbackStopped !== undefined && value.feedbackStopped !== true) {
    return `${DELIVERY_FIELD}.feedbackStopped is not true`
  }
  if (
    value.notifiedReviewLimit !== undefined &&
    !isPositiveSafeInteger(value.notifiedReviewLimit)
  ) {
    return `${DELIVERY_FIELD}.notifiedReviewLimit is not a whole number of at least 1`
  }
  return (
    feedbackIdsIssue(value.answered, `${DELIVERY_FIELD}.answered`) ??
    boundaryIssue(value.boundary, value.feedbackCursor, DELIVERY_FIELD) ??
    roundIssue(value.round) ??
    postedIssue(value.posted) ??
    urlIssue(String(value.url))
  )
}

export type { DeliveryRecord, FeedbackRoundRecord }
export { deliveryRecordIssue, MAX_POSTED_NOTES, rememberPosted, sameRequest }
