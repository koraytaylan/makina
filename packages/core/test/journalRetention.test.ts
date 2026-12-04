/** How long journals are kept: by the age of their last write, and by what they take in all. */
import { expect, test } from "bun:test"
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  DAY_MS,
  expiredJournals,
  JOURNAL_KEPT_DAYS,
  MAX_JOURNALS_BYTES,
  pruneJournals,
} from "../src/journalRetention.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-journal-sweep-")
const NOW_YEAR = 2030
const NOW = Date.UTC(NOW_YEAR, 0, 1)
/** Idle days inside a journal's keeping, the first younger than the second. */
const RECENT_DAYS = 3
const OLDER_DAYS = 5
const HALF = MAX_JOURNALS_BYTES / 2

function stored(path: string, idleDays: number, bytes = 1) {
  return { path, bytes, writtenAt: NOW - idleDays * DAY_MS }
}

test("a journal untouched past its keeping is removed, and a younger one stays", () => {
  const journals = [stored("old", JOURNAL_KEPT_DAYS + 1), stored("young", JOURNAL_KEPT_DAYS - 1)]
  expect(expiredJournals(journals, NOW).map((journal) => journal.path)).toEqual(["old"])
})

test("past the size bound the longest untouched go first, and one written within a day never goes", () => {
  const journals = [
    stored("newer", RECENT_DAYS, HALF),
    stored("older", OLDER_DAYS, HALF),
    stored("live", 0, HALF),
  ]
  expect(expiredJournals(journals, NOW).map((journal) => journal.path)).toEqual(["older"])
  expect(expiredJournals([stored("live", 0, MAX_JOURNALS_BYTES * 2)], NOW)).toEqual([])
})

test("a sweep removes an expired journal folder from disk and keeps the rest", async () => {
  const root = await scratch()
  const folder = async (name: string, idleDays: number) => {
    const path = join(root, "repository", name)
    await mkdir(path, { recursive: true })
    const file = join(path, "events.0001.jsonl")
    await writeFile(file, "{}\n")
    const when = new Date(Date.now() - idleDays * DAY_MS)
    await utimes(file, when, when)
    await utimes(path, when, when)
  }
  await folder("expired", JOURNAL_KEPT_DAYS + 1)
  await folder("kept", 1)
  await pruneJournals(root)
  expect(await readdir(join(root, "repository"))).toEqual(["kept"])
})

test("a sweep of a state home with no journals does nothing", async () => {
  await expect(pruneJournals(join(await scratch(), "absent"))).resolves.toBeUndefined()
})
