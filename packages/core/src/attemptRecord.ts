import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { errorMessage } from "./errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { makinaStateHome, repoKey } from "./stateHome.ts"

/**
 * Durable, append-only records of factory attempts (repairs, implementation admissions),
 * so a refusal or outcome survives the chat session that reported it.
 */

/**
 * Where a repository's attempt records live: per-user host state, never the checkout, so a
 * refused attempt leaves the repository's files, index and history exactly as they were.
 */
export function attemptRecordDirectory(root: string, ...parts: string[]): string {
  return join(makinaStateHome(), "attempts", repoKey(root), ...parts)
}

/** Write one attempt record as a new, uniquely named file in `directory`, with its timestamp. */
export async function writeAttemptRecord(
  directory: string,
  record: Record<string, unknown>,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await writeFileAtomic(
    join(directory, `${randomUUID()}.json`),
    `${JSON.stringify({ ...record, at: new Date().toISOString() }, null, 2)}\n`,
    { mode: PRIVATE_FILE_MODE, durable: true },
  )
}

/**
 * Run a record write and return the note to append to the outcome it describes: empty
 * when the record was written, so a failed write never hides the outcome itself.
 */
export async function recordNote(write: () => Promise<void>): Promise<string> {
  try {
    await write()
    return ""
  } catch (error) {
    return `\nAttempt record could not be written: ${errorMessage(error)}`
  }
}
