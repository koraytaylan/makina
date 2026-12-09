/**
 * Why each sub-item a reading left out was left out, as the intake record keeps it beside `left`. A
 * reason is a reader's words, so it is bounded and one printable line.
 */
import { printableStart, printableText } from "./excerpt.ts"
import type { LeftOut } from "./itemReadingTypes.ts"
import { isPlainRecord } from "./record.ts"

/** One left-out sub-item with its reason. */
interface LeftReason {
  key: string
  reason: string
}

/** Most reasons a record keeps: one for each sub-item it can name as left out. */
const MAX_LEFT_REASONS = 100
/** Longest sub-item key a reason names. */
const MAX_LEFT_REASON_KEY_CHARACTERS = 100
/** Longest reason a record keeps. */
const MAX_LEFT_REASON_CHARACTERS = 500
/** What a reason says when the reader gave none, so every left-out sub-item has one. */
const NO_REASON = "no reason was given"

function isLine(limit: number): (value: unknown) => boolean {
  return (value) =>
    typeof value === "string" &&
    value !== "" &&
    value.length <= limit &&
    printableText(value) === value
}

const isKey = isLine(MAX_LEFT_REASON_KEY_CHARACTERS)
const isReason = isLine(MAX_LEFT_REASON_CHARACTERS)

function isLeftReason(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    Object.keys(value).length === 2 &&
    isKey(value.key) &&
    isReason(value.reason)
  )
}

/** Whether `value` is a list of 1 to {@link MAX_LEFT_REASONS} reasons, each of exactly a key and a reason. */
function isLeftReasonList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_LEFT_REASONS &&
    value.every(isLeftReason)
  )
}

/** What a record's `leftReasons` field is checked by and what a refusal says it should be. */
const leftReasonsRule = {
  valid: isLeftReasonList,
  expected: `a list of 1 to ${MAX_LEFT_REASONS} sub-item keys with their reasons`,
}

/**
 * Why the `leftReasons` of `record` do not say why exactly the sub-items its `left` names were left
 * out, or undefined when they do, or when it has none: each key once, and no key that `left` lacks.
 * Reasons without `left` are refused. Reads a record whose fields are already judged sound alone.
 */
function leftReasonsIssue(record: Record<string, unknown>): string | undefined {
  const left = record.left as readonly string[] | undefined
  const reasons = record.leftReasons as readonly LeftReason[] | undefined
  if (reasons === undefined) {
    return undefined
  }
  const keys = reasons.map((entry) => entry.key)
  if (left === undefined || new Set(keys).size !== keys.length) {
    return "intake record.leftReasons is not one reason for each key of left"
  }
  if (keys.length !== left.length || !left.every((key) => keys.includes(key))) {
    return "intake record.leftReasons is not one reason for each key of left"
  }
  return undefined
}

/** The reasons of the sub-items `left` as a record keeps them: bounded, on one line, never empty. */
function leftReasonsOf(left: readonly LeftOut[]): LeftReason[] {
  return left.map(({ key, reason }) => ({
    key,
    reason: printableStart(reason, MAX_LEFT_REASON_CHARACTERS).trim() || NO_REASON,
  }))
}

export type { LeftReason }
export { leftReasonsIssue, leftReasonsOf, leftReasonsRule, MAX_LEFT_REASON_CHARACTERS, NO_REASON }
