/** The field checks and close-state validation of an intake record. */

import { hasExactKeys, isPlainRecord, isPositiveSafeInteger } from "./record.ts"

function boundedText(limit: number): (value: unknown) => boolean {
  return (value) => typeof value === "string" && value !== "" && value.length <= limit
}

function oneOf(values: readonly string[]) {
  return {
    valid: (value: unknown) => typeof value === "string" && values.includes(value),
    expected: `one of ${values.join(", ")}`,
  }
}

/** A list of at most `limit` entries that each satisfy `entry`; an empty list is a sound one. */
function boundedList(
  limit: number,
  entry: (value: unknown) => boolean,
): (value: unknown) => boolean {
  return (value) => Array.isArray(value) && value.length <= limit && value.every(entry)
}

function isRetrySchedule(value: Record<string, unknown>): boolean {
  return (
    isPositiveSafeInteger(value.at) &&
    Number.isFinite(new Date(value.at).getTime()) &&
    isPositiveSafeInteger(value.failures)
  )
}

function isCycleCheck(value: unknown): boolean {
  return isPlainRecord(value) && hasExactKeys(value, ["at", "failures"]) && isRetrySchedule(value)
}

const cycleCheckRule = {
  valid: isCycleCheck,
  expected: "a check time and positive failure count",
}

function isIntakeRetry(value: unknown, validCause: (cause: unknown) => boolean): boolean {
  return (
    isPlainRecord(value) &&
    hasExactKeys(value, ["at", "failures", "cause"]) &&
    isRetrySchedule(value) &&
    validCause(value.cause)
  )
}

/** A retry can delay an initial look, a check for changes or an interrupted or legacy reading. */
function retryStateIssue(record: Record<string, unknown>, state: string): string | undefined {
  if (record.approvalRetry !== undefined && (state !== "ready" || record.read !== true)) {
    return " has an approval retry without a ready reading"
  }
  if (record.cycleCheck !== undefined && (state !== "blocked" || record.source !== "github")) {
    return " has a cycle check without a blocked GitHub item"
  }
  if (
    record.partsRetry === undefined ||
    state === "deferred" ||
    state === "blocked" ||
    state === "planning" ||
    (state === "ready" && record.read !== true)
  ) {
    return undefined
  }
  return ` is ${state} but has a sub-item retry`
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

export {
  boundedList,
  boundedText,
  closeStateIssue,
  cycleCheckRule,
  isIntakeRetry,
  oneOf,
  retryStateIssue,
}
