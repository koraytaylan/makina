/** The Git capture files a load's sweep removes: those a host killed between opening and unlinking one left behind. */
import { expect, test } from "bun:test"
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { GIT_OUTPUT_PREFIX, gitOutputDirectory } from "../src/gitProcess.ts"
import { DAY_MS } from "../src/journalRetention.ts"
import { MAX_SWEPT_CAPTURES, sweepGitCaptures } from "../src/journalSweep.ts"
import { mapSequentially } from "../src/sequential.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-capture-sweep-")
/** A margin on either side of the day a capture file is kept for. */
const MARGIN_MS = 60_000

/** A file `name` in `directory`, last written `idleMs` ago. */
async function aged(directory: string, name: string, idleMs: number): Promise<void> {
  const file = join(directory, name)
  await writeFile(file, "")
  const when = new Date(Date.now() - idleMs)
  await utimes(file, when, when)
}

test("the sweep reads the directory Git output files are opened in", () => {
  expect(gitOutputDirectory().endsWith(join(".cache", "makina", "git-output"))).toBe(true)
})

test("a sweep removes a capture file written more than a day ago and never a younger one", async () => {
  const directory = await scratch()
  await aged(directory, `${GIT_OUTPUT_PREFIX}left-behind`, DAY_MS + MARGIN_MS)
  await aged(directory, `${GIT_OUTPUT_PREFIX}live`, DAY_MS - MARGIN_MS)
  await aged(directory, `${GIT_OUTPUT_PREFIX}new`, 0)
  await sweepGitCaptures(directory)
  expect((await readdir(directory)).sort()).toEqual([
    `${GIT_OUTPUT_PREFIX}live`,
    `${GIT_OUTPUT_PREFIX}new`,
  ])
})

test("a sweep leaves every file that is not a capture file, and a directory under a capture file's name", async () => {
  const directory = await scratch()
  await aged(directory, "another-file", DAY_MS * 2)
  await mkdir(join(directory, `${GIT_OUTPUT_PREFIX}directory`))
  const old = new Date(Date.now() - DAY_MS * 2)
  await utimes(join(directory, `${GIT_OUTPUT_PREFIX}directory`), old, old)
  await sweepGitCaptures(directory)
  expect((await readdir(directory)).sort()).toEqual([
    "another-file",
    `${GIT_OUTPUT_PREFIX}directory`,
  ])
})

test("one sweep reads a bounded number of entries, and a missing directory is nothing to sweep", async () => {
  const directory = await scratch()
  const beyond = 3
  const names = Array.from(
    { length: MAX_SWEPT_CAPTURES + beyond },
    (_, index) => `${GIT_OUTPUT_PREFIX}${index}`,
  )
  await mapSequentially(names, (name) => aged(directory, name, DAY_MS * 2))
  await sweepGitCaptures(directory)
  expect(await readdir(directory)).toHaveLength(beyond)
  await sweepGitCaptures(directory)
  expect(await readdir(directory)).toEqual([])
  expect(await sweepGitCaptures(join(directory, "absent"))).toBeUndefined()
})
