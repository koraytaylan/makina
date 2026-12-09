/** The reading card's reducer: phases and reader events in, the card out, with every untrusted text bounded to a line. */
import { expect, test } from "bun:test"
import process from "node:process"
import type { ItemReaderEvent, ItemReadingPhase } from "../src/itemReadingTypes.ts"
import {
  ITEM_ROW_ID,
  type ReadingInput,
  readingCard,
  readingCardId,
  reducedReadingCard,
  taskRowId,
} from "../src/readingCard.ts"
import {
  MAX_WORK_NOTE_CHARACTERS,
  MAX_WORK_TEXT_CHARACTERS,
  workCardIssue,
} from "../src/workCardShape.ts"
import type { WorkItem } from "../src/workSource.ts"
import { CARD_START, EVENT_GAP_MS } from "./workCardFixture.ts"

const FIRST_EVENT = CARD_START + EVENT_GAP_MS
const SECOND_EVENT = FIRST_EVENT + EVENT_GAP_MS
const THIRD_EVENT = SECOND_EVENT + EVENT_GAP_MS
const WRITER = { pid: process.pid, startedAt: CARD_START }

function item(changes: Partial<WorkItem> = {}): WorkItem {
  return {
    key: "ABC-12",
    title: "Integer math",
    body: "Add it.",
    url: "https://tracker.example/ABC-12",
    parts: [
      { key: "201", title: "Add", body: "", url: "u", open: true },
      { key: "202", title: "Subtract", body: "", url: "u", open: true },
      { key: "203", title: "Done long ago", body: "", url: "u", open: false },
    ],
    ...changes,
  }
}

/** The card after `inputs`, each a second after the one before it. */
function played(inputs: readonly ReadingInput[], from = readingCard(item(), CARD_START, WRITER)) {
  let card = from
  let at = CARD_START
  for (const input of inputs) {
    at += EVENT_GAP_MS
    card = reducedReadingCard(card, input, at)
  }
  return card
}

const phase = (value: ItemReadingPhase | undefined): ReadingInput => ({
  kind: "phase",
  phase: value,
})
const event = (value: ItemReaderEvent): ReadingInput => value

test("a reading starts as one waiting row for the item's reader and one for each open sub-item", () => {
  const card = readingCard(item(), CARD_START, WRITER)
  expect(card).toMatchObject({
    id: "reading:ABC-12",
    kind: "reading",
    item: "ABC-12",
    title: "Integer math",
    stage: "starting",
    startedAt: CARD_START,
    updatedAt: CARD_START,
    writer: WRITER,
  })
  expect(card.rows).toEqual([
    { id: ITEM_ROW_ID, name: "Item reader", state: "queued" },
    { id: taskRowId("201"), name: "201 Add", state: "queued" },
    { id: taskRowId("202"), name: "202 Subtract", state: "queued" },
  ])
  expect(workCardIssue(card)).toBeUndefined()
})

test("an item without sub-items has one task row, the item itself", () => {
  const card = readingCard(item({ parts: undefined }), CARD_START, WRITER)
  expect(card.rows.map((row) => row.id)).toEqual([ITEM_ROW_ID, taskRowId("ABC-12")])
  expect(card.rows[1]?.name).toBe("ABC-12 Integer math")
  expect(readingCardId("ABC-12")).toBe(card.id)
})

test("the stage follows the phase, with the task count and the ready branch as its note, and an ended reading changes nothing", () => {
  const first = played([phase({ phase: "reading-item" })])
  expect(first).toMatchObject({ stage: "reading-item" })
  expect(first.note).toBeUndefined()
  const parts = played([phase({ phase: "reading-parts", parts: 2 })])
  expect(parts).toMatchObject({ stage: "reading-parts", note: "2 tasks" })
  const ready = played([
    phase({ phase: "reading-parts", parts: 1 }),
    phase({ phase: "recording" }),
    phase({ phase: "ready", branch: "plans/item-abc-12" }),
  ])
  expect(ready).toMatchObject({ stage: "ready", note: "plans/item-abc-12" })
  const ended = played([phase({ phase: "recording" }), phase(undefined)])
  expect(ended).toMatchObject({ stage: "recording" })
})

test("the item's reader starts with its model and ends with how many tasks it split the item into", () => {
  const card = played([
    event({ kind: "item-started", model: "provider/architect" }),
    event({ kind: "item-read", tasks: 2 }),
  ])
  expect(card.model).toBe("provider/architect")
  expect(card.rows[0]).toEqual({
    id: ITEM_ROW_ID,
    name: "Item reader",
    state: "done",
    startedAt: FIRST_EVENT,
    endedAt: SECOND_EVENT,
    note: "split into 2 tasks",
  })
})

test("an item the reader rejects ends its row as left, with the reason", () => {
  const card = played([
    event({ kind: "item-started", model: "m" }),
    event({ kind: "item-rejected", reason: "it asks for\nwhat cannot be done" }),
  ])
  expect(card.rows[0]).toMatchObject({
    state: "left",
    note: "it asks for what cannot be done",
  })
})

test("each task's reader starts, then ends read with how many files it touches", () => {
  const card = played([
    event({ kind: "task-started", key: "201" }),
    event({ kind: "task-read", key: "201", files: 1 }),
    event({ kind: "task-started", key: "202" }),
  ])
  expect(card.rows[1]).toMatchObject({
    state: "done",
    startedAt: FIRST_EVENT,
    endedAt: SECOND_EVENT,
    note: "1 file",
  })
  expect(card.rows[2]).toEqual({
    id: taskRowId("202"),
    name: "202 Subtract",
    state: "running",
    startedAt: THIRD_EVENT,
  })
  expect(card.left).toBeUndefined()
})

test("a task its reader leaves out is a left row and a left-out sub-item with the reason on one bounded line", () => {
  const reason = `superseded\nby another sub-item ${"x".repeat(MAX_WORK_NOTE_CHARACTERS)}`
  const card = played([
    event({ kind: "task-started", key: "202" }),
    event({ kind: "task-left", key: "202", reason }),
    event({ kind: "task-left", key: "202", reason: "again" }),
  ])
  const [, , row] = card.rows
  expect(row?.state).toBe("left")
  expect(row?.note?.length).toBeLessThanOrEqual(MAX_WORK_NOTE_CHARACTERS)
  expect(row?.note).not.toContain("\n")
  expect(card.left).toHaveLength(1)
  expect(card.left?.[0]).toMatchObject({ key: "202", title: "Subtract" })
  expect(card.left?.[0]?.reason).toContain("superseded by another sub-item")
  expect(workCardIssue(card)).toBeUndefined()
})

test("a reader replaced by a fresh one marks its row, the item's own or a task's", () => {
  const card = played([
    event({ kind: "item-started", model: "m" }),
    event({ kind: "reader-replaced" }),
    event({ kind: "task-started", key: "201" }),
    event({ kind: "reader-replaced", key: "201" }),
  ])
  expect(card.rows[0]).toMatchObject({ state: "running", fresh: true })
  expect(card.rows[1]).toMatchObject({ state: "running", fresh: true })
  expect(card.rows[2]?.fresh).toBeUndefined()
})

test("a task read again goes back to waiting, flagged, with its first end forgotten, and is worked or left out on the new answer", () => {
  const read = [
    event({ kind: "task-started", key: "202" }),
    event({ kind: "task-read", key: "202", files: 3 }),
    event({ kind: "task-again", key: "202" }),
  ]
  const waiting = played(read)
  expect(waiting.rows[2]).toEqual({
    id: taskRowId("202"),
    name: "202 Subtract",
    state: "queued",
    again: true,
  })
  const worked = played([
    ...read,
    event({ kind: "task-started", key: "202" }),
    event({ kind: "task-read", key: "202", files: 1 }),
  ])
  expect(worked.rows[2]).toMatchObject({ state: "done", again: true, note: "1 file" })
  const left = played([
    ...read,
    event({ kind: "task-started", key: "202" }),
    event({ kind: "task-left", key: "202", reason: "it needs 201" }),
  ])
  expect(left.rows[2]).toMatchObject({ state: "left", again: true, note: "it needs 201" })
  expect(left.left?.map((entry) => entry.key)).toEqual(["202"])
})

test("an event for a row the card does not have changes nothing", () => {
  const start = readingCard(item(), CARD_START, WRITER)
  const card = played([
    event({ kind: "task-started", key: "999" }),
    event({ kind: "task-read", key: "999", files: 1 }),
    event({ kind: "reader-replaced", key: "999" }),
    event({ kind: "task-again", key: "999" }),
  ])
  expect(card.rows).toEqual(start.rows)
})

test("a title, a model and a name from the tracker are cut to one printable bounded line", () => {
  const long = `${"t".repeat(MAX_WORK_TEXT_CHARACTERS)}\nsecond line`
  const card = played(
    [event({ kind: "item-started", model: `${long}` })],
    readingCard(
      item({ title: long, parts: [{ key: "201", title: long, body: "", url: "u", open: true }] }),
      CARD_START,
      WRITER,
    ),
  )
  expect(card.title.length).toBeLessThanOrEqual(MAX_WORK_TEXT_CHARACTERS)
  expect(card.model?.length).toBeLessThanOrEqual(MAX_WORK_TEXT_CHARACTERS)
  expect(card.rows[1]?.name.length).toBeLessThanOrEqual(MAX_WORK_TEXT_CHARACTERS)
  expect(workCardIssue(card)).toBeUndefined()
})
