/**
 * The work cards of a repository on disk: written privately and atomically, read back fail closed,
 * a dead writer's card marked stale and never hidden, and the change signal for a view that redraws
 * on events.
 */

import { expect, test } from "bun:test"
import { chmod, mkdir, readdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { PERMISSION_MODULUS, PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import { intakeFileName, listIntakeRecords } from "../src/intakeRecord.ts"
import {
  MAX_WORK_NOTE_CHARACTERS,
  MAX_WORK_ROWS,
  MAX_WORK_TEXT_CHARACTERS,
} from "../src/workCardShape.ts"
import {
  MAX_WORK_CARD_BYTES,
  MAX_WORK_CARD_FILES,
  onWorkChange,
  readWorkCards,
  removeWorkCard,
  saveWorkCard,
  workCardDirectory,
} from "../src/workCards.ts"
import { trackerTarget } from "../src/workSource.ts"
import { NO_ACCESS_MODE, RUNS_AS_ROOT } from "./execution.ts"
import { fixture, registerPlanningBranchFixtures } from "./planningBranchFixture.ts"
import {
  CARD_START,
  EVENT_GAP_MS,
  endedProcessId,
  sampleCard,
  sampleRow,
} from "./workCardFixture.ts"

registerPlanningBranchFixtures()

/** Digits that number the cards a test plants. */
const ID_DIGITS = 3

/** Writes `text` as the file a card named `id` would be, in the card directory of `root`. */
async function plantFile(root: string, file: string, text: string): Promise<void> {
  const directory = await workCardDirectory(root)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, file), text)
}

test("a saved card reads back whole, from a private file in a private directory", async () => {
  const root = await fixture()
  const card = sampleCard({ rows: [sampleRow("task:1", { note: "2 files" })] })
  await saveWorkCard(root, card)
  const read = await readWorkCards(root)
  expect(read.issues).toEqual([])
  expect(read.cards).toEqual([{ ...card, stale: false }])
  const directory = await workCardDirectory(root)
  expect((await stat(directory)).mode % PERMISSION_MODULUS).toBe(PRIVATE_DIRECTORY_MODE)
  expect((await stat(join(directory, intakeFileName(card.id)))).mode % PERMISSION_MODULUS).toBe(
    PRIVATE_FILE_MODE,
  )
  // No temporary file is left beside it.
  expect(await readdir(directory)).toEqual([intakeFileName(card.id)])
})

test("a card saved again replaces the earlier one, and several cards read oldest first", async () => {
  const root = await fixture()
  const later = CARD_START + EVENT_GAP_MS
  await saveWorkCard(root, sampleCard({ id: "reading:B", startedAt: later }))
  await saveWorkCard(root, sampleCard({ id: "reading:A", startedAt: later }))
  await saveWorkCard(root, sampleCard({ id: "planning:z", kind: "planning" }))
  await saveWorkCard(root, sampleCard({ id: "reading:A", startedAt: later, stage: "recording" }))
  const { cards } = await readWorkCards(root)
  expect(cards.map(({ id, stage }) => [id, stage])).toEqual([
    ["planning:z", "reading-parts"],
    ["reading:A", "recording"],
    ["reading:B", "reading-parts"],
  ])
})

test("a repository with no card reads none, and a card is kept apart from the intake records", async () => {
  const root = await fixture()
  expect(await readWorkCards(root)).toEqual({ cards: [], issues: [] })
  await saveWorkCard(root, sampleCard())
  expect(
    await listIntakeRecords(
      root,
      trackerTarget("github", "https://api.github.com", "acme/widgets"),
    ),
  ).toEqual([])
})

test("a card that is not sound, or holds more than a card may, is refused and nothing is written", async () => {
  const root = await fixture()
  const refusal = await saveWorkCard(root, sampleCard({ stage: "" })).catch((error: Error) => error)
  expect((refusal as Error).message).toBe(
    "refused to save the work card reading:ABC-12: work card.stage is not a stage",
  )
  // Every row at its note bound still fits a card in bytes: the byte bound is a second guard.
  const big = sampleCard({
    title: "t".repeat(MAX_WORK_TEXT_CHARACTERS),
    rows: Array.from({ length: MAX_WORK_ROWS }, (_, index) =>
      sampleRow(`task:${index}`, {
        name: "n".repeat(MAX_WORK_TEXT_CHARACTERS),
        note: "r".repeat(MAX_WORK_NOTE_CHARACTERS),
      }),
    ),
  })
  const tooBig = await saveWorkCard(root, big).catch((error: Error) => error)
  expect((tooBig as Error).message).toBe(
    `refused to save the work card reading:ABC-12: it exceeds ${MAX_WORK_CARD_BYTES} bytes`,
  )
  expect(await readWorkCards(root)).toEqual({ cards: [], issues: [] })
})

test("a malformed, oversized, misplaced or unsound file is skipped and named, never thrown, and the others are read", async () => {
  const root = await fixture()
  await saveWorkCard(root, sampleCard())
  await plantFile(root, "notjson.json", "{")
  await plantFile(root, "oversized.json", " ".repeat(MAX_WORK_CARD_BYTES + 1))
  await plantFile(root, "unsound.json", JSON.stringify({ ...sampleCard(), kind: "run" }))
  await plantFile(root, "misplaced.json", JSON.stringify(sampleCard()))
  await plantFile(root, "note.txt", "not a card file")
  const { cards, issues } = await readWorkCards(root)
  expect(cards.map((card) => card.id)).toEqual(["reading:ABC-12"])
  const byFile = Object.fromEntries(issues.map((issue) => [issue.file, issue.cause]))
  expect(Object.keys(byFile).toSorted(compareCodeUnits)).toEqual([
    "misplaced.json",
    "notjson.json",
    "oversized.json",
    "unsound.json",
  ])
  expect(byFile["notjson.json"]).toContain("it is not JSON")
  expect(byFile["oversized.json"]).toContain(`exceeds ${MAX_WORK_CARD_BYTES} bytes`)
  expect(byFile["unsound.json"]).toBe("work card.kind is not a card kind")
  expect(byFile["misplaced.json"]).toBe("it holds the card reading:ABC-12, which is not kept here")
})

test("a card file that is a directory is named and never read as a card", async () => {
  const root = await fixture()
  const directory = await workCardDirectory(root)
  await mkdir(join(directory, "dir.json"), { recursive: true })
  const { cards, issues } = await readWorkCards(root)
  expect(cards).toEqual([])
  expect(issues.map((issue) => issue.file)).toEqual(["dir.json"])
})

test("no more than the most cards a read looks at are read, and the rest are named", async () => {
  const root = await fixture()
  const surplus = 2
  const ids = Array.from(
    { length: MAX_WORK_CARD_FILES + surplus },
    (_, index) => `reading:${String(index).padStart(ID_DIGITS, "0")}`,
  )
  await Promise.all(
    ids.map((id) => plantFile(root, intakeFileName(id), JSON.stringify(sampleCard({ id })))),
  )
  const { cards, issues } = await readWorkCards(root)
  expect(cards).toHaveLength(MAX_WORK_CARD_FILES)
  expect(issues).toHaveLength(surplus)
  expect(issues[0]?.cause).toBe(`more than ${MAX_WORK_CARD_FILES} cards are kept; it was not read`)
})

test("the card of a writer that no longer runs is marked stale, not hidden, and a live writer's is not", async () => {
  const root = await fixture()
  const gone = await endedProcessId()
  await saveWorkCard(root, sampleCard({ id: "reading:dead", writer: { pid: gone, startedAt: 1 } }))
  await saveWorkCard(root, sampleCard({ id: "reading:live" }))
  const { cards, issues } = await readWorkCards(root)
  expect(issues).toEqual([])
  expect(cards.map(({ id, stale }) => `${id} ${stale}`)).toEqual([
    "reading:dead true",
    "reading:live false",
  ])
})

test("a removed card is gone, removing one that is gone is no failure, and removal waits for earlier writes", async () => {
  const root = await fixture()
  await removeWorkCard(root, "reading:none")
  const writes = [
    saveWorkCard(root, sampleCard({ stage: "reading-item" })),
    saveWorkCard(root, sampleCard({ stage: "recording" })),
    removeWorkCard(root, "reading:ABC-12"),
  ]
  await Promise.all(writes)
  expect(await readWorkCards(root)).toEqual({ cards: [], issues: [] })
})

test("writes of one card keep the order they were asked in, even asked together", async () => {
  const root = await fixture()
  await Promise.all(["a", "b", "c", "d"].map((stage) => saveWorkCard(root, sampleCard({ stage }))))
  expect((await readWorkCards(root)).cards.map((card) => card.stage)).toEqual(["d"])
})

test("listeners are told the checkout root after each write and removal, until they stop listening", async () => {
  const root = await fixture()
  const told: string[] = []
  const stop = onWorkChange((checkout) => told.push(checkout))
  await saveWorkCard(root, sampleCard())
  await removeWorkCard(root, "reading:ABC-12")
  expect(told).toEqual([root, root])
  stop()
  await saveWorkCard(root, sampleCard())
  expect(told).toHaveLength(2)
})

test("a listener that throws is swallowed and later listeners are still told; a refused write tells none", async () => {
  const root = await fixture()
  const told: string[] = []
  const stopThrowing = onWorkChange(() => {
    throw new Error("a view failed")
  })
  const stopRecording = onWorkChange((checkout) => told.push(checkout))
  await saveWorkCard(root, sampleCard())
  expect(told).toEqual([root])
  await saveWorkCard(root, sampleCard({ stage: "" })).catch(() => undefined)
  expect(told).toEqual([root])
  stopThrowing()
  stopRecording()
})

test("a card directory that cannot be listed is the read's own failure", async () => {
  const root = await fixture()
  await saveWorkCard(root, sampleCard())
  const directory = await workCardDirectory(root)
  await chmod(directory, NO_ACCESS_MODE)
  const failure = await readWorkCards(root)
    .then(() => undefined)
    .catch((error: Error) => error)
    .finally(() => chmod(directory, PRIVATE_DIRECTORY_MODE))
  // Running as root reads the directory anyway: there is then no failure to see.
  expect(failure === undefined).toBe(RUNS_AS_ROOT)
})
