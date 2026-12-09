/**
 * Why each sub-item a reading left out was left out, as the intake record keeps it beside `left`. A
 * reason is a reader's words, so it is bounded and one printable line.
 */
import { printableStart, printableText } from "./excerpt.ts"
import type { LeftOut } from "./itemReadingTypes.ts"
import { isPlainRecord } from "./record.ts"
import type { WorkItemPart } from "./workSource.ts"

/** One left-out sub-item with its reason, and its title when the item as it was read gave one. */
interface LeftReason {
  key: string
  reason: string
  title?: string
}

/** Most reasons a record keeps: one for each sub-item it can name as left out. */
const MAX_LEFT_REASONS = 100
/** Longest sub-item key a reason names. */
const MAX_LEFT_REASON_KEY_CHARACTERS = 100
/** Longest reason a record keeps. */
const MAX_LEFT_REASON_CHARACTERS = 500
/** Longest title a reason keeps for its sub-item. */
const MAX_LEFT_REASON_TITLE_CHARACTERS = 200
/** The fields of a reason without and with a title. */
const BARE_REASON_FIELDS = 2
const TITLED_REASON_FIELDS = 3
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
const isTitle = isLine(MAX_LEFT_REASON_TITLE_CHARACTERS)

function isLeftReason(value: unknown): boolean {
  if (!(isPlainRecord(value) && isKey(value.key) && isReason(value.reason))) {
    return false
  }
  const fields = Object.keys(value).length
  return fields === BARE_REASON_FIELDS || (fields === TITLED_REASON_FIELDS && isTitle(value.title))
}

/** Whether `value` is a list of 1 to {@link MAX_LEFT_REASONS} reasons, each of exactly a key and a reason, or those and a title. */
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

/**
 * The reasons of the sub-items `left` as a record keeps them: bounded, on one line, never empty. A
 * sub-item named in `parts` (the item as it was read) keeps its title, bounded the same way, unless
 * the title is blank.
 */
function leftReasonsOf(
  left: readonly LeftOut[],
  parts: readonly Pick<WorkItemPart, "key" | "title">[] = [],
): LeftReason[] {
  return left.map(({ key, reason }) => {
    const title = printableStart(
      parts.find((part) => part.key === key)?.title ?? "",
      MAX_LEFT_REASON_TITLE_CHARACTERS,
    ).trim()
    return {
      key,
      reason: printableStart(reason, MAX_LEFT_REASON_CHARACTERS).trim() || NO_REASON,
      ...(title !== "" && { title }),
    }
  })
}

export type { LeftReason }
export {
  leftReasonsIssue,
  leftReasonsOf,
  leftReasonsRule,
  MAX_LEFT_REASON_CHARACTERS,
  MAX_LEFT_REASON_TITLE_CHARACTERS,
  NO_REASON,
}
