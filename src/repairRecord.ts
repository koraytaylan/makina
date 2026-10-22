import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { factoryDir } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"

/** Durable records of repair attempts under the factory state, so a refusal or outcome outlives its chat. */

/**
 * Durable record of one repair attempt: every admission refusal, terminal outcome and
 * driver error is written under the factory state, so its reason outlives the chat.
 */
export async function recordRepairAttempt(
  root: string,
  record: Record<string, unknown>,
): Promise<void> {
  const directory = join(factoryDir(root), "repairs")
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await writeFileAtomic(
    join(directory, `${randomUUID()}.json`),
    `${JSON.stringify({ ...record, at: new Date().toISOString() }, null, 2)}\n`,
    { mode: PRIVATE_FILE_MODE, durable: true },
  )
}

/** The record phase of a terminal outcome. */
export function outcomePhase(ok: boolean): string {
  if (ok) {
    return "accepted"
  }
  return "failed"
}

/** Record an outcome; a write failure is returned as a note, never allowed to hide the outcome. */
export function recordOutcome(root: string, record: Record<string, unknown>): Promise<string> {
  return recordRepairAttempt(root, record).then(
    () => "",
    (persist: unknown) => `\nRepair record could not be written: ${errorMessage(persist)}`,
  )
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
