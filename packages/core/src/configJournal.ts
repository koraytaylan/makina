/** The `[journal]` table: how much disk a repository's journals may take. */
import { refuseUnknownKeys, tableValue } from "./configTable.ts"
import { isPositiveSafeInteger } from "./record.ts"
import type { FactoryConfig } from "./types.ts"

/** Megabytes a repository's journals may take when the settings name none. */
const DEFAULT_JOURNAL_MEGABYTES = 2048
/** The keys `[journal]` takes. */
const JOURNAL_KEYS = ["max_megabytes"] as const

/**
 * Read `[journal]` into `config`.
 * @throws {Error} When the table is malformed or its size is not a positive integer.
 */
function applyJournal(value: unknown, config: Pick<FactoryConfig, "journalMaxMegabytes">): void {
  const table = tableValue(value, "journal")
  if (table === undefined) {
    return
  }
  refuseUnknownKeys(table, "journal", JOURNAL_KEYS)
  const megabytes = table.max_megabytes
  if (megabytes === undefined) {
    return
  }
  if (!isPositiveSafeInteger(megabytes)) {
    throw new Error("factory.toml: journal.max_megabytes must be an integer >= 1")
  }
  config.journalMaxMegabytes = megabytes
}

export { applyJournal, DEFAULT_JOURNAL_MEGABYTES }
