/**
 * The sweep a loading plugin instance makes: of its own repository's journals, within what its settings allow,
 * and of the Git capture files a killed host left behind.
 */
import type { Dir, Dirent } from "node:fs"
import { lstat, opendir, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadJournalByteLimit } from "./config.ts"
import { GIT_OUTPUT_PREFIX, gitOutputDirectory } from "./gitProcess.ts"
import { DAY_MS, pruneJournals } from "./journalRetention.ts"
import type { Journal } from "./journalWriter.ts"
import { noop } from "./noop.ts"

/** The directory entries one sweep of the Git capture files reads at most. */
const MAX_SWEPT_CAPTURES = 256

/** The first `limit` entries an open directory yields. */
async function firstEntries(directory: Dir, limit: number): Promise<Dirent[]> {
  if (limit === 0) {
    return []
  }
  const entry = await directory.read()
  if (entry === null) {
    return []
  }
  return [entry, ...(await firstEntries(directory, limit - 1))]
}

/** Removes the file at `path` when it was last written more than a day before `now`. */
async function removeStaleCapture(path: string, now: number): Promise<void> {
  const info = await lstat(path)
  if (info.isFile() && now - info.mtimeMs > DAY_MS) {
    await unlink(path)
  }
}

async function sweepCaptures(directory: string, now: number): Promise<void> {
  const opened = await opendir(directory)
  try {
    const captures = (await firstEntries(opened, MAX_SWEPT_CAPTURES)).filter((entry) =>
      entry.name.startsWith(GIT_OUTPUT_PREFIX),
    )
    await Promise.allSettled(
      captures.map((entry) => removeStaleCapture(join(directory, entry.name), now)),
    )
  } finally {
    await opened.close()
  }
}

/**
 * Removes the Git capture files (outputFile in gitProcess.ts) a host left in `directory` when it was killed
 * between opening one and unlinking it: among the first {@link MAX_SWEPT_CAPTURES} entries read, each file
 * of that name last written more than a day ago. A younger file may be the capture of a process that still
 * runs, and is never removed. Nothing here matters to the load, so every failure is ignored: a missing
 * directory, an entry that cannot be read and a removal that fails alike.
 */
async function sweepGitCaptures(
  directory: string = gitOutputDirectory(),
  now = Date.now(),
): Promise<void> {
  await sweepCaptures(directory, now).catch(noop)
}

/**
 * Removes the Git capture files a killed host left behind ({@link sweepGitCaptures}), then prunes the journals
 * beside `journal`, those of the repository `directory` belongs to, or the shared ones for no directory.
 * Settings that cannot be read remove no journal.
 * @throws {Error} When the settings or a journal cannot be read, the settings are invalid, or a removal fails.
 */
async function sweepJournals(journal: Journal, directory: string | undefined): Promise<void> {
  await sweepGitCaptures()
  await pruneJournals(dirname(journal.directory), await loadJournalByteLimit(directory))
}

export { MAX_SWEPT_CAPTURES, sweepGitCaptures, sweepJournals }
