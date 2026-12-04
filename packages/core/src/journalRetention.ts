/**
 * Bounds what a repository's journals take on disk: past the bytes its settings allow, the longest untouched are
 * removed first. A journal written within the last day is never removed, since a running process may still be
 * writing it, so the bound can be passed for that long.
 */
import type { Dirent } from "node:fs"
import { lstat, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { unlessMissing } from "./fsPath.ts"
import { forEachSequentially, mapSequentially } from "./sequential.ts"

/** Milliseconds in one day. */
const DAY_MS = 86_400_000

/** One journal folder, as a sweep sees it. */
interface StoredJournal {
  readonly path: string
  readonly bytes: number
  /** The newest write of any file in it. */
  readonly writtenAt: number
}

async function directoriesOf(directory: string): Promise<string[]> {
  const entries = await unlessMissing(readdir(directory, { withFileTypes: true }), [] as Dirent[])
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(directory, entry.name))
}

/** The size and newest write of the files under `path`; a file removed meanwhile counts for nothing. */
async function storedJournal(path: string): Promise<StoredJournal> {
  const entries = await unlessMissing(
    readdir(path, { recursive: true, withFileTypes: true }),
    [] as Dirent[],
  )
  const files = entries.filter((entry) => entry.isFile())
  const stats = await mapSequentially(files, (entry) =>
    unlessMissing(lstat(join(entry.parentPath, entry.name))),
  )
  const own = await unlessMissing(lstat(path))
  return {
    path,
    bytes: stats.reduce((total, stat) => total + (stat?.size ?? 0), 0),
    writtenAt: Math.max(own?.mtimeMs ?? 0, ...stats.map((stat) => stat?.mtimeMs ?? 0)),
  }
}

/** Which of `journals` a sweep at `now` removes to bring them within `maxBytes`. */
function journalsPast(
  journals: readonly StoredJournal[],
  maxBytes: number,
  now: number,
): StoredJournal[] {
  const oldestFirst = journals.toSorted((left, right) => left.writtenAt - right.writtenAt)
  let total = journals.reduce((sum, journal) => sum + journal.bytes, 0)
  return oldestFirst.filter((journal) => {
    const removed = total > maxBytes && now - journal.writtenAt > DAY_MS
    if (removed) {
      total -= journal.bytes
    }
    return removed
  })
}

/**
 * Removes journals of the repository folder `folder` until they take no more than `maxBytes`.
 * @throws {Error} When a journal cannot be read or removed.
 */
async function pruneJournals(folder: string, maxBytes: number, now = Date.now()): Promise<void> {
  const journals = await mapSequentially(await directoriesOf(folder), storedJournal)
  await forEachSequentially(journalsPast(journals, maxBytes, now), (journal) =>
    rm(journal.path, { recursive: true, force: true }),
  )
}

export type { StoredJournal }
export { DAY_MS, journalsPast, pruneJournals }
