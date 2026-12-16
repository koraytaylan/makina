/** The field checks and close-state validation of an intake record. */

import { hasExactKeys, isPlainRecord, isPositiveSafeInteger } from "./record.ts"

function boundedText(limit: number): (value: unknown) => boolean {
  return (value) => typeof value === "string" && value !== "" && value.length <= limit
}

function oneOf(values: readonly string[]): (value: unknown) => boolean {
  return (value) => typeof value === "string" && values.includes(value)
}

/** A list of at most `limit` entries that each satisfy `entry`; an empty list is a sound one. */
function boundedList(
  limit: number,
  entry: (value: unknown) => boolean,
): (value: unknown) => boolean {
  return (value) => Array.isArray(value) && value.length <= limit && value.every(entry)
}

function isCloseRetry(value: unknown, validCause: (cause: unknown) => boolean): boolean {
  return (
    isPlainRecord(value) &&
    hasExactKeys(value, ["at", "failures", "cause"]) &&
    isPositiveSafeInteger(value.at) &&
    Number.isFinite(new Date(value.at).getTime()) &&
    isPositiveSafeInteger(value.failures) &&
    validCause(value.cause)
  )
}

/** Validate the consistency of close fields after their individual shapes have been checked. */
function closeStateIssue(record: Record<string, unknown>, state: string): string | undefined {
  if (record.closeRetry !== undefined && state !== "approved") {
    return ` is ${state} but has a close retry`
  }
  if (record.closedPartCount === undefined) {
    return undefined
  }
  if (state !== "approved") {
    return ` is ${state} but has sub-item close progress`
  }
  const count = record.closedPartCount as number
  const parts = (record.parts as string[] | undefined)?.length ?? 0
  if (count > parts || (record.completionPosted === true && count !== parts)) {
    return ".closedPartCount disagrees with its sub-items or completion comment"
  }
  return undefined
}

export { boundedList, boundedText, closeStateIssue, isCloseRetry, oneOf }
