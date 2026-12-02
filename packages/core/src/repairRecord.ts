import { attemptRecordDirectory, recordNote, writeAttemptRecord } from "./attemptRecord.ts"
import { errorMessage } from "./errorMessage.ts"

/** Durable record of one repair attempt under the factory state. */
function recordRepairAttempt(root: string, record: Record<string, unknown>): Promise<void> {
  return writeAttemptRecord(attemptRecordDirectory(root, "repairs"), record)
}

/** The record phase of a repair that stopped to ask the user what to amend; it is not a failure. */
export const NEEDS_ANSWERS_PHASE = "needs-answers"

/** The record phase of a terminal outcome. */
export function outcomePhase(ok: boolean): string {
  if (ok) {
    return "accepted"
  }
  return "failed"
}

/** Record an outcome; a failed write is returned as a note, never allowed to hide the outcome. */
export function recordOutcome(root: string, record: Record<string, unknown>): Promise<string> {
  return recordNote(() => recordRepairAttempt(root, record))
}

/** The error with a note appended to its message, keeping the original as its cause. */
export function withNote(error: unknown, note: string): unknown {
  if (!note) {
    return error
  }
  return new Error(`${errorMessage(error)}${note}`, { cause: error })
}

/**
 * The admission refusal as the error to throw, with its record. A refusal whose record
 * cannot be written says so in the same error, so neither reason is lost.
 */
export async function refusedRepairWithRecord(
  root: string,
  request: { request: string },
  error: unknown,
): Promise<Error> {
  const refusal = errorMessage(error)
  try {
    await recordRepairAttempt(root, { ...request, phase: "refused", detail: refusal })
    if (error instanceof Error) {
      return error
    }
    return new Error(refusal)
  } catch (persist) {
    return new Error(
      `${refusal}; repair refusal record could not be written: ${errorMessage(persist)}`,
    )
  }
}
