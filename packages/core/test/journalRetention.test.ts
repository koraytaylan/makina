/** What a repository's journals may take, and which of them a sweep removes to stay within it. */
import { expect, test } from "bun:test"
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadJournalByteLimit } from "../src/config.ts"
import { DEFAULT_JOURNAL_MEGABYTES } from "../src/configJournal.ts"
import { gitOk } from "../src/git.ts"
import { createJournal } from "../src/journal.ts"
import { DAY_MS, journalsPast, pruneJournals } from "../src/journalRetention.ts"
import { sweepJournals } from "../src/journalSweep.ts"
import { parsedLines, refusal } from "./configRefusal.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-journal-sweep-")
const NOW_YEAR = 2030
const NOW = Date.UTC(NOW_YEAR, 0, 1)
/** Idle days past the day a journal is protected for, the first younger than the second. */
const RECENT_DAYS = 3
const OLDER_DAYS = 500
const BOUND = 1000
const HALF = BOUND / 2
const BYTES_PER_MEGABYTE = 1_048_576
const CONFIGURED_MEGABYTES = 5

function stored(path: string, idleDays: number, bytes: number) {
  return { path, bytes, writtenAt: NOW - idleDays * DAY_MS }
}

/** A journal folder in `repository` holding `bytes`, last written `idleDays` ago. */
async function journalFolder(
  repository: string,
  name: string,
  bytes: number,
  idleDays: number,
): Promise<void> {
  const path = join(repository, name)
  await mkdir(path, { recursive: true })
  const file = join(path, "events.0001.jsonl")
  await writeFile(file, "x".repeat(bytes))
  const when = new Date(Date.now() - idleDays * DAY_MS)
  await utimes(file, when, when)
  await utimes(path, when, when)
}

/** A repository whose settings hold `lines`. */
async function configuredRepository(...lines: string[]): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".makina", "factory.toml"), `${lines.join("\n")}\n`)
  return root
}

test("journals within their bound are all kept, however long untouched", () => {
  const journals = [stored("ancient", OLDER_DAYS, HALF), stored("recent", RECENT_DAYS, HALF)]
  expect(journalsPast(journals, BOUND, NOW)).toEqual([])
})

test("past the bound the longest untouched go first, and one written within a day never goes", () => {
  const journals = [
    stored("newer", RECENT_DAYS, HALF),
    stored("older", OLDER_DAYS, HALF),
    stored("live", 0, HALF),
  ]
  expect(journalsPast(journals, BOUND, NOW).map((journal) => journal.path)).toEqual(["older"])
  expect(journalsPast([stored("live", 0, BOUND * 2)], BOUND, NOW)).toEqual([])
})

test("a sweep removes journals from disk until the rest fit", async () => {
  const repository = await scratch()
  await journalFolder(repository, "older", HALF, OLDER_DAYS)
  await journalFolder(repository, "newer", HALF, RECENT_DAYS)
  await pruneJournals(repository, HALF)
  expect(await readdir(repository)).toEqual(["newer"])
})

test("a sweep of a folder that does not exist does nothing", async () => {
  await expect(pruneJournals(join(await scratch(), "absent"), 0)).resolves.toBeUndefined()
})

test("[journal] max_megabytes bounds the journals, and a bound that is not a positive integer or an unknown key is refused", () => {
  expect(parsedLines().journalMaxMegabytes).toBe(DEFAULT_JOURNAL_MEGABYTES)
  expect(parsedLines("[journal]").journalMaxMegabytes).toBe(DEFAULT_JOURNAL_MEGABYTES)
  expect(
    parsedLines("[journal]", `max_megabytes = ${CONFIGURED_MEGABYTES}`).journalMaxMegabytes,
  ).toBe(CONFIGURED_MEGABYTES)
  for (const value of ["0", "-1", "1.5", '"2048"']) {
    expect(refusal("[journal]", `max_megabytes = ${value}`)).toContain(
      "journal.max_megabytes must be an integer >= 1",
    )
  }
  expect(refusal("[journal]", "max_days = 30")).toContain("journal.max_days is not a setting")
})

test("the byte bound is read from a checkout's settings, a linked worktree's from its main checkout's", async () => {
  const root = await configuredRepository("[journal]", `max_megabytes = ${CONFIGURED_MEGABYTES}`)
  await gitOk(root, ["commit", "-q", "--allow-empty", "-m", "start"])
  const linked = join(await scratch(), "linked")
  await gitOk(root, ["worktree", "add", "-q", "--detach", linked])
  const bytes = CONFIGURED_MEGABYTES * BYTES_PER_MEGABYTE
  expect(await loadJournalByteLimit(root)).toBe(bytes)
  expect(await loadJournalByteLimit(linked)).toBe(bytes)
  expect(await loadJournalByteLimit(undefined)).toBe(DEFAULT_JOURNAL_MEGABYTES * BYTES_PER_MEGABYTE)
})

test("a load's sweep keeps to its own repository's folder and bound, and removes nothing under invalid settings", async () => {
  const state = await scratch()
  const own = join(state, "own")
  const other = join(state, "other")
  await journalFolder(own, "older", BYTES_PER_MEGABYTE, OLDER_DAYS)
  await journalFolder(own, "newer", BYTES_PER_MEGABYTE, RECENT_DAYS)
  await journalFolder(other, "older", BYTES_PER_MEGABYTE * 2, OLDER_DAYS)
  const journal = createJournal(join(own, "current"), {})
  const invalid = await configuredRepository("[journal]", "max_megabytes = 0")
  await expect(sweepJournals(journal, invalid)).rejects.toThrow("journal.max_megabytes")
  expect(await readdir(own)).toHaveLength(2)
  await sweepJournals(journal, await configuredRepository("[journal]", "max_megabytes = 1"))
  expect(await readdir(own)).toEqual(["newer"])
  expect(await readdir(other)).toEqual(["older"])
})
