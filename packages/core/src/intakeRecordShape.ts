/** The shape of an intake record, its bounds and its fail-closed validator. */
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { type LeftReason, leftReasonsIssue, leftReasonsRule } from "./intakeLeftReasons.ts"
import {
  boundedList,
  boundedText,
  closeStateIssue,
  cycleCheckRule,
  isIntakeRetry,
  oneOf,
  retryStateIssue,
} from "./intakeRecordChecks.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { isNonNegativeSafeInteger, isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { DIGEST_PATTERN } from "./sha256.ts"
import type { TrackerTarget } from "./workSource.ts"

/** `completed` means implementation ended without a configured tracker transition. */
type IntakeState = "planning" | "ready" | "approved" | "done" | "completed" | "blocked" | "deferred"

/** A tracker intake reads items from. */
type IntakeSourceKind = TrackerTarget["source"]

interface IntakeRetry {
  at: number
  failures: number
  cause: string
}

/** An item taken or deferred before its claim; every field is host-written, and the title is bounded and printable. */
interface IntakeRecord extends TrackerTarget {
  key: string
  url: string
  title: string
  /** sha256 of what the item was last read from, its title, body and sub-items; a blocked item is tried again when it differs. */
  digest: string
  state: IntakeState
  /** Reading attempts spent on this digest. */
  attempts: number
  /** The planning branch, once the reading made one ready. */
  branch?: string
  /** The plans the approved batch published, as their slugs. */
  plans?: string[]
  /** The keys of the open sub-items the item was read with, which are closed with it. */
  parts?: string[]
  /** The length of the prefix of `parts` the tracker has acknowledged closing, while approved. */
  closedPartCount?: number
  /**
   * The keys of the open sub-items the reading left out of the work: they stay open on the tracker,
   * each with a comment, and the item's completion comment names them. Absent when none was left out.
   */
  left?: string[]
  /**
   * Why each of the sub-items in `left` was left out, a reader's words on one bounded line. A
   * record saved before the reasons were kept has none.
   */
  leftReasons?: LeftReason[]
  /** Why a blocked item is blocked, bounded. */
  cause?: string
  /** The last refused close and the earliest automatic retry, in milliseconds since the epoch. */
  closeRetry?: IntakeRetry
  approvalRetry?: IntakeRetry
  /** Retry fetching sub-items without spending a reading attempt or replacing an earlier block. */
  partsRetry?: IntakeRetry
  /** A cycle confirmed in the tracker, checked again without reading comments or starting readers. */
  cycleCheck?: Pick<IntakeRetry, "at" | "failures">
  /** The last notice given about this item's approval or its close, so an unchanged one is not repeated. */
  noticed?: string
  /**
   * Set before the comment that the item's plans are complete is posted, so a close that is tried
   * again never posts it twice. A record saved before the comment was tried has no such field.
   */
  completionPosted?: true
  /**
   * Set when a reading made the record ready, so its branch holds the plan the host wrote from the
   * item. A ready record without it is from a version that authored plans for an item, and its
   * branch is never approved in code.
   */
  read?: true
  /**
   * The ids the tracker gave every comment posted on the item or on one of its sub-items, oldest
   * first, so a later reading of the item never takes one for a person's. The newest
   * {@link MAX_INTAKE_POSTED} are kept.
   */
  posted?: string[]
  /**
   * The sha256 digests of the reading comments posted, each of the comment's target key and text,
   * saved before the comment is, so the same text is never posted twice. The newest
   * {@link MAX_INTAKE_NOTED} are kept.
   */
  noted?: string[]
}

/** The fields each state needs beyond the required ones, so no state is recorded without its evidence. */
const STATE_NEEDS: Readonly<Record<IntakeState, readonly (keyof IntakeRecord)[]>> = {
  planning: [],
  ready: ["branch"],
  approved: ["branch", "plans"],
  done: ["branch", "plans"],
  completed: ["branch", "plans"],
  blocked: ["cause"],
  deferred: ["partsRetry"],
}

const INTAKE_SOURCES: readonly IntakeSourceKind[] = ["github", "gitlab", "azure", "jira"]

/** Longest title a record keeps, in UTF-16 code units. */
const MAX_INTAKE_TITLE_CHARACTERS = 200
/** Longest item key or URL a record keeps. */
const MAX_INTAKE_REFERENCE_CHARACTERS = 2048
/** Longest cause or notice a record keeps. */
const MAX_INTAKE_CAUSE_CHARACTERS = 2000
/** Most plans one item's approved batch may publish into a record. */
const MAX_INTAKE_PLANS = 64
/** Most sub-items a record keeps, worked or left out: the most one item is read with. */
const MAX_INTAKE_PARTS = 100
/** Longest sub-item key a record keeps, so a full list stays well inside a record's byte bound. */
const MAX_INTAKE_PART_KEY_CHARACTERS = 100

/** Most comment ids a record keeps; an older one is dropped. */
const MAX_INTAKE_POSTED = 1000
/** Longest comment id a record keeps. */
const MAX_INTAKE_POSTED_ID_CHARACTERS = 100
/** Most reading-comment digests a record keeps; an older one is dropped. */
const MAX_INTAKE_NOTED = 400

const RECORD = "intake record"

/** Whether `branch` names a planning branch, as a record's branch must. */
function isPlanningBranch(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.startsWith(PLANNING_BRANCH_PREFIX) &&
    value.length > PLANNING_BRANCH_PREFIX.length &&
    value.length <= MAX_INTAKE_REFERENCE_CHARACTERS
  )
}

function isPlanList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_INTAKE_PLANS &&
    value.every((slug) => typeof slug === "string" && planDirectoryPattern.test(slug))
  )
}

function isPartList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_INTAKE_PARTS &&
    value.every(boundedText(MAX_INTAKE_PART_KEY_CHARACTERS))
  )
}

/** One field: its key, whether it is required, its check and what a failed check says of the value. */
interface FieldRule {
  readonly key: keyof IntakeRecord
  readonly required: boolean
  readonly valid: (value: unknown) => boolean
  readonly expected: string
}

const REFERENCE = {
  valid: boundedText(MAX_INTAKE_REFERENCE_CHARACTERS),
  expected: `a non-empty string of at most ${MAX_INTAKE_REFERENCE_CHARACTERS} characters`,
}
const CAUSE = {
  valid: boundedText(MAX_INTAKE_CAUSE_CHARACTERS),
  expected: `a non-empty string of at most ${MAX_INTAKE_CAUSE_CHARACTERS} characters`,
}
const DIGEST = {
  valid: (value: unknown) => typeof value === "string" && DIGEST_PATTERN.test(value),
  expected: "a sha256 digest in hex",
}
const PARTS = {
  valid: isPartList,
  expected: `a list of 1 to ${MAX_INTAKE_PARTS} sub-item keys`,
}

const RETRY = {
  valid: (value: unknown) => isIntakeRetry(value, CAUSE.valid),
  expected: "a retry time, positive failure count and bounded cause",
}

const FIELD_RULES: readonly FieldRule[] = [
  { key: "source", required: true, ...oneOf(INTAKE_SOURCES) },
  { key: "tracker", required: true, ...DIGEST },
  { key: "key", required: true, ...REFERENCE },
  { key: "url", required: true, ...REFERENCE },
  {
    key: "title",
    required: true,
    valid: (value) => typeof value === "string" && value.length <= MAX_INTAKE_TITLE_CHARACTERS,
    expected: `a string of at most ${MAX_INTAKE_TITLE_CHARACTERS} characters`,
  },
  { key: "digest", required: true, ...DIGEST },
  { key: "state", required: true, ...oneOf(Object.keys(STATE_NEEDS)) },
  {
    key: "attempts",
    required: true,
    valid: isNonNegativeSafeInteger,
    expected: "a whole number of at least 0",
  },
  { key: "branch", required: false, valid: isPlanningBranch, expected: "a planning branch name" },
  {
    key: "plans",
    required: false,
    valid: isPlanList,
    expected: `a list of 1 to ${MAX_INTAKE_PLANS} plan names`,
  },
  { key: "parts", required: false, ...PARTS },
  {
    key: "closedPartCount",
    required: false,
    valid: (value) => isPositiveSafeInteger(value) && value <= MAX_INTAKE_PARTS,
    expected: `a whole number between 1 and ${MAX_INTAKE_PARTS}`,
  },
  { key: "left", required: false, ...PARTS },
  { key: "leftReasons", required: false, ...leftReasonsRule },
  { key: "cause", required: false, ...CAUSE },
  { key: "noticed", required: false, ...CAUSE },
  { key: "approvalRetry", required: false, ...RETRY },
  { key: "closeRetry", required: false, ...RETRY },
  { key: "partsRetry", required: false, ...RETRY },
  { key: "cycleCheck", required: false, ...cycleCheckRule },
  { key: "completionPosted", required: false, valid: (value) => value === true, expected: "true" },
  { key: "read", required: false, valid: (value) => value === true, expected: "true" },
  {
    key: "posted",
    required: false,
    valid: boundedList(MAX_INTAKE_POSTED, boundedText(MAX_INTAKE_POSTED_ID_CHARACTERS)),
    expected: `a list of at most ${MAX_INTAKE_POSTED} comment ids of at most ${MAX_INTAKE_POSTED_ID_CHARACTERS} characters`,
  },
  {
    key: "noted",
    required: false,
    valid: boundedList(MAX_INTAKE_NOTED, DIGEST.valid),
    expected: `a list of at most ${MAX_INTAKE_NOTED} sha256 digests in hex`,
  },
]

const KNOWN_KEYS: ReadonlySet<string> = new Set(FIELD_RULES.map((rule) => rule.key))

function fieldIssue(record: Record<string, unknown>, rule: FieldRule): string | undefined {
  const value = record[rule.key]
  if (value === undefined) {
    if (rule.required) {
      return `${RECORD}.${rule.key} is missing`
    }
    return undefined
  }
  if (!rule.valid(value)) {
    return `${RECORD}.${rule.key} is not ${rule.expected}`
  }
  return undefined
}

/**
 * Why `value` is not a sound {@link IntakeRecord}, naming the field and what is wrong with it, or
 * undefined when it is one: every field typed and bounded, no unknown key, and the fields its state
 * needs present.
 */
function intakeRecordIssue(value: unknown): string | undefined {
  if (!isPlainRecord(value)) {
    return `${RECORD} is not an object`
  }
  const unknownKey = Object.keys(value).find((key) => !KNOWN_KEYS.has(key))
  if (unknownKey !== undefined) {
    return `${RECORD} has the unknown key ${JSON.stringify(unknownKey)}`
  }
  const issue = FIELD_RULES.map((rule) => fieldIssue(value, rule)).find(
    (found) => found !== undefined,
  )
  if (issue !== undefined) {
    return issue
  }
  const reasons = leftReasonsIssue(value)
  if (reasons !== undefined) {
    return reasons
  }
  const state = value.state as IntakeState
  const retryIssue = retryStateIssue(value, state) ?? closeStateIssue(value, state)
  if (retryIssue !== undefined) {
    return RECORD + retryIssue
  }
  const missing = STATE_NEEDS[state].find((key) => value[key] === undefined)
  if (missing !== undefined) {
    return `${RECORD} is ${state} but has no ${missing}`
  }
  return undefined
}

/** `list` with `value` last, the oldest entries dropped past `limit`. */
function newestOf(list: readonly string[] | undefined, value: string, limit: number): string[] {
  return [...(list ?? []), value].slice(-limit)
}

/**
 * `record` with the id of a comment makina posted kept, the oldest ids dropped past
 * {@link MAX_INTAKE_POSTED}; the record itself when the id is none a record may keep.
 */
function withPostedId(record: IntakeRecord, id: string): IntakeRecord {
  if (!boundedText(MAX_INTAKE_POSTED_ID_CHARACTERS)(id)) {
    return record
  }
  return { ...record, posted: newestOf(record.posted, id, MAX_INTAKE_POSTED) }
}

/** `record` with the digest of a reading comment kept, the oldest dropped past {@link MAX_INTAKE_NOTED}. */
function withNoted(record: IntakeRecord, digest: string): IntakeRecord {
  return { ...record, noted: newestOf(record.noted, digest, MAX_INTAKE_NOTED) }
}

export type { IntakeRecord, IntakeRetry, IntakeSourceKind, IntakeState }
export {
  intakeRecordIssue,
  MAX_INTAKE_CAUSE_CHARACTERS,
  MAX_INTAKE_NOTED,
  MAX_INTAKE_PARTS,
  MAX_INTAKE_POSTED,
  MAX_INTAKE_POSTED_ID_CHARACTERS,
  MAX_INTAKE_TITLE_CHARACTERS,
  withNoted,
  withPostedId,
}
