import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"
import { commitAll } from "../src/gitTree.ts"
import { findingsBeyondSnapshot } from "../src/taskReviewDelivery.ts"
import type { Finding } from "../src/types.ts"
import { findingLastLine } from "../src/verdict.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-review-delivery-")

/** The judged module's line count; its last line has no newline. */
const MODULE_LINES = 150
/** The judged notes' line count; each line has its newline. */
const NOTES_LINES = 2
const PAST_MODULE = MODULE_LINES + 1
const PAST_NOTES = NOTES_LINES + 1
const RANGE_START = MODULE_LINES - 10
const RANGE_END = MODULE_LINES + 10
const MISSING_LINE = 999
/** A range locator's end line, and the line a `line:column` locator names. */
const RANGE_END_LINE = 674
const COLUMN_LOCATOR_LINE = 12

const MODULE = Array.from(
  { length: MODULE_LINES },
  (_unused, index) => `export const v${index} = ${index}`,
).join("\n")
const NOTES = "first\nsecond\n"

/** A finding that names one file locator, its title being the locator itself. */
function finding(file: string): Finding {
  return { title: file, file }
}

/** A repository whose one commit holds the judged module and notes, and returns that commit. */
async function judgedCommit(): Promise<{ root: string; head: string }> {
  const root = await scratch()
  await initTestRepository(root)
  await writeFile(join(root, "mathmod.ts"), MODULE)
  await writeFile(join(root, "notes.md"), NOTES)
  await commitAll(root, "test: the judged snapshot")
  return { root, head: (await gitOk(root, ["rev-parse", "HEAD"])).trim() }
}

test("a finding's last line is its locator's line, range end or line of line:column", () => {
  const last = (file: string | undefined) => findingLastLine({ title: "issue", file })
  expect(last(`crates/a.rs:671-${RANGE_END_LINE}`)).toBe(RANGE_END_LINE)
  expect(last(`src/a.ts:${COLUMN_LOCATOR_LINE}:4`)).toBe(COLUMN_LOCATOR_LINE)
  expect(last(`src/a.ts:${COLUMN_LOCATOR_LINE}`)).toBe(COLUMN_LOCATOR_LINE)
  expect(last("src/a.ts")).toBeUndefined()
  expect(last(undefined)).toBeUndefined()
})

test("a finding past the end of its judged file is flagged, one within it is not", async () => {
  const { root, head } = await judgedCommit()
  const flagged = await findingsBeyondSnapshot(root, head, [
    finding(`mathmod.ts:${MODULE_LINES}`),
    finding(`mathmod.ts:${PAST_MODULE}`),
    finding(`mathmod.ts:${RANGE_START}-${RANGE_END}`),
    finding(`notes.md:${NOTES_LINES}`),
    finding(`notes.md:${PAST_NOTES}`),
  ])
  expect(flagged.map((candidate) => candidate.file)).toEqual([
    `mathmod.ts:${PAST_MODULE}`,
    `mathmod.ts:${RANGE_START}-${RANGE_END}`,
    `notes.md:${PAST_NOTES}`,
  ])
})

test("findings that name no line, no file or a file the commit lacks are not flagged", async () => {
  const { root, head } = await judgedCommit()
  const flagged = await findingsBeyondSnapshot(root, head, [
    finding("mathmod.ts"),
    finding(`missing.ts:${MISSING_LINE}`),
    finding("src/"),
    finding(""),
  ])
  expect(flagged).toEqual([])
})

test("the judged commit decides, not a working tree edited after it", async () => {
  const { root, head } = await judgedCommit()
  await writeFile(join(root, "mathmod.ts"), `${MODULE}\nexport const extra = 1\n`)
  const flagged = await findingsBeyondSnapshot(root, head, [finding(`mathmod.ts:${PAST_MODULE}`)])
  expect(flagged.map((candidate) => candidate.file)).toEqual([`mathmod.ts:${PAST_MODULE}`])
})

test("a file cited by its absolute path in the checkout is judged as that file, and a path outside it is not judged", async () => {
  const { root, head } = await judgedCommit()
  const absolute = join(root, "mathmod.ts")
  const flagged = await findingsBeyondSnapshot(root, head, [
    finding(`${absolute}:${MODULE_LINES}`),
    finding(`${absolute}:${PAST_MODULE}`),
    finding(`${join(root, "..", "elsewhere.ts")}:${PAST_MODULE}`),
    finding(`../elsewhere.ts:${PAST_MODULE}`),
  ])
  expect(flagged.map((candidate) => candidate.file)).toEqual([`${absolute}:${PAST_MODULE}`])
})
