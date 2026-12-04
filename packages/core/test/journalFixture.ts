/** Journals for tests: one over a scratch directory, and the entries any journal has written. */
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { unlessMissing } from "../src/fsPath.ts"
import { createJournal } from "../src/journal.ts"
import type { Journal } from "../src/journalWriter.ts"
import { parseJsonText } from "../src/jsonSpans.ts"
import { mapSequentially } from "../src/sequential.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-journal-")
/** What follows a stream's name in the name of one of its files. */
const SEGMENT_SUFFIX = /^\d+\.jsonl$/u

/** A journal over a directory of its own, loaded for no instance: entries reach it only through its scope. */
async function testJournal(): Promise<Journal> {
  return createJournal(join(await scratch(), "journal"), { test: true })
}

/** The entries of a stream (`events`, or `sessions/<id>`) of the journal in `directory`, oldest first. */
async function journalEntries(
  directory: string,
  stream = "events",
): Promise<Record<string, unknown>[]> {
  const folder = join(directory, stream, "..")
  const prefix = `${stream.split("/").at(-1)}.`
  const names = await unlessMissing(readdir(folder), [] as string[])
  const files = names
    .filter((name) => name.startsWith(prefix) && SEGMENT_SUFFIX.test(name.slice(prefix.length)))
    .toSorted(compareCodeUnits)
  const texts = await mapSequentially(files, (name) => readFile(join(folder, name), "utf8"))
  return texts
    .join("")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => parseJsonText(line) as Record<string, unknown>)
}

/** The entries of one type in the journal's events. */
async function journalOfType(directory: string, type: string): Promise<Record<string, unknown>[]> {
  const entries = await journalEntries(directory)
  return entries.filter((entry) => entry.type === type)
}

export { journalEntries, journalOfType, testJournal }
