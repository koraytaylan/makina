/** The sweep a loading plugin instance makes of its own repository's journals, within what its settings allow. */
import { dirname } from "node:path"
import { loadJournalByteLimit } from "./config.ts"
import { pruneJournals } from "./journalRetention.ts"
import type { Journal } from "./journalWriter.ts"

/**
 * Prunes the journals beside `journal`, those of the repository `directory` belongs to, or the shared ones for no
 * directory. Settings that cannot be read remove nothing.
 * @throws {Error} When the settings or a journal cannot be read, the settings are invalid, or a removal fails.
 */
async function sweepJournals(journal: Journal, directory: string | undefined): Promise<void> {
  await pruneJournals(dirname(journal.directory), await loadJournalByteLimit(directory))
}

export { sweepJournals }
