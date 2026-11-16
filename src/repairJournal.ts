/**
 * A repair's durable journal: every stage and host step, rewritten atomically as it happens, under
 * the repository's attempt records. A write that fails throws a RepairJournalError, so a repair never
 * runs without the record that says what it did.
 */
import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { attemptRecordDirectory } from "./attemptRecord.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { RepairJournalError } from "./repairJournalError.ts"

/** Longest text one journal entry keeps: enough for a proof's whole output, still bounded. */
const MAX_ENTRY_CHARACTERS = 20_000
/** Most entries a journal keeps; entries past it are counted in `dropped`, never silently lost. */
const MAX_JOURNAL_ENTRIES = 500

interface JournalEntry {
  readonly at: string
  readonly stage: string
  readonly message: string
}

/** The journal of one repair, identified by its subject (the batch branch or the plan slugs). */
export function openRepairJournal(root: string, subject: string): RepairJournalFile {
  const path = join(attemptRecordDirectory(root, "repairs", "journal"), `${randomUUID()}.json`)
  return new RepairJournalFile(path, subject)
}

/** The journal file of one repair; `note` rewrites it with every entry so far. */
export class RepairJournalFile {
  readonly path: string
  private readonly subject: string
  private readonly entries: JournalEntry[] = []
  private dropped = 0

  constructor(path: string, subject: string) {
    this.path = path
    this.subject = subject
  }

  /** Append one entry and rewrite the file. @throws {RepairJournalError} When the write fails. */
  async note(stage: string, message: string): Promise<void> {
    if (this.entries.length < MAX_JOURNAL_ENTRIES) {
      this.entries.push({
        at: new Date().toISOString(),
        stage,
        message: excerpt(message, MAX_ENTRY_CHARACTERS),
      })
    } else {
      this.dropped += 1
    }
    const body = { subject: this.subject, dropped: this.dropped, entries: this.entries }
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
      await writeFileAtomic(this.path, `${JSON.stringify(body, null, 2)}\n`, {
        mode: PRIVATE_FILE_MODE,
        durable: true,
      })
    } catch (error) {
      throw new RepairJournalError(`${this.path}: ${errorMessage(error)}`, { cause: error })
    }
  }
}
