/**
 * Bounds what journals take on disk: one untouched for {@link JOURNAL_KEPT_DAYS} days is removed, and past
 * {@link MAX_JOURNALS_BYTES} in all the longest untouched go first. A journal written within the last day is
 * never removed, since a running process may still be writing it.
 */
import type { Dirent } from "node:fs"
import { lstat, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { unlessMissing } from "./fsPath.ts"
import { forEachSequentially, mapSequentially } from "./sequential.ts"

/** Milliseconds in one day. */
const DAY_MS = 86_400_000
/** Days a journal is kept after its last write. */
const JOURNAL_KEPT_DAYS = 30
/** Bytes all journals together may take before the longest untouched are removed. */
const MAX_JOURNALS_BYTES = 2_147_483_648

/** One journal folder, as a sweep sees it. */
interface StoredJournal {
  readonly path: string
  readonly bytes: number
  /** The newest write of any file in it. */
  readonly writtenAt: number
}

async function entriesOf(directory: string): Promise<Dirent[]> {
  return await unlessMissing(readdir(directory, { withFileTypes: true }), [] as Dirent[])
}

async function directoriesOf(directory: string): Promise<string[]> {
  const entries = await entriesOf(directory)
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

/** The journals under `root`, which holds one directory per repository and one journal per directory below it. */
async function storedJournals(root: string): Promise<StoredJournal[]> {
  const repositories = await directoriesOf(root)
  const journals = await mapSequentially(repositories, directoriesOf)
  return mapSequentially(journals.flat(), storedJournal)
}

/** Which of `journals` a sweep at `now` removes. */
function expiredJournals(journals: readonly StoredJournal[], now: number): StoredJournal[] {
  const oldestFirst = journals.toSorted((left, right) => left.writtenAt - right.writtenAt)
  let total = journals.reduce((sum, journal) => sum + journal.bytes, 0)
  return oldestFirst.filter((journal) => {
    const idle = now - journal.writtenAt
    const expired =
      idle > JOURNAL_KEPT_DAYS * DAY_MS || (total > MAX_JOURNALS_BYTES && idle > DAY_MS)
    if (expired) {
      total -= journal.bytes
    }
    return expired
  })
}

/**
 * Removes the journals under `root` that are past their keeping.
 * @throws {Error} When a journal cannot be read or removed.
 */
async function pruneJournals(root: string, now = Date.now()): Promise<void> {
  const expired = expiredJournals(await storedJournals(root), now)
  await forEachSequentially(expired, (journal) =>
    rm(journal.path, { recursive: true, force: true }),
  )
}

export type { StoredJournal }
export { DAY_MS, expiredJournals, JOURNAL_KEPT_DAYS, MAX_JOURNALS_BYTES, pruneJournals }
