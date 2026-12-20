/**
 * The card of the reading of one tracker item, as a pure reducer: the phases and reader events of a
 * reading in, the card out. One row for the item's reader and one for each task's, whose key is the
 * sub-item's, or the item's own for an item with none. Texts of the tracker and the reasons of a
 * reader are untrusted: each is bounded and kept to one printable line.
 */
import { countOf } from "./countText.ts"
import { printableStart } from "./excerpt.ts"
import { readTasks } from "./itemQuotation.ts"
import type { ItemReaderEvent, ItemReadingPhase } from "./itemReadingTypes.ts"
import { withChangedRow, withRow } from "./workCardRows.ts"
import {
  MAX_WORK_NOTE_CHARACTERS,
  MAX_WORK_TEXT_CHARACTERS,
  type WorkCard,
  type WorkCardWriter,
  type WorkRow,
} from "./workCardShape.ts"
import type { WorkItem } from "./workSource.ts"

/** The id of the row of the item's own reader. */
const ITEM_ROW_ID = "reader:item"

/** The stage of a card before the reading reports its first phase. */
const STARTING_STAGE = "starting"

/** What a reading card is told: a phase of the reading, or what one reader did. */
type ReadingInput =
  { readonly kind: "phase"; readonly phase: ItemReadingPhase | undefined } | ItemReaderEvent

/** The id of the card of the reading of the item `key`. */
function readingCardId(key: string): string {
  return `reading:${key}`
}

/** The id of the row of the reader of the task `key`. */
function taskRowId(key: string): string {
  return `task:${key}`
}

/**
 * The card of a reading that starts at `at`: the item's reader and every task's reader waiting. The
 * tasks are the item's open sub-items, or the item itself when it has none.
 */
function readingCard(item: WorkItem, at: number, writer: WorkCardWriter): WorkCard {
  const itemRow: WorkRow = { id: ITEM_ROW_ID, name: "Item reader", state: "queued" }
  let rows: WorkRow[] = [itemRow]
  for (const task of readTasks(item)) {
    rows = withRow(rows, {
      id: taskRowId(task.key),
      name: printableStart(`${task.key} ${task.title}`, MAX_WORK_TEXT_CHARACTERS),
      state: "queued",
    })
  }
  return {
    id: readingCardId(item.key),
    kind: "reading",
    item: item.key,
    title: printableStart(item.title, MAX_WORK_TEXT_CHARACTERS),
    stage: STARTING_STAGE,
    startedAt: at,
    updatedAt: at,
    rows,
    writer,
  }
}

function bounded(text: string): string {
  return printableStart(text, MAX_WORK_NOTE_CHARACTERS)
}

/** The row `row` with the fields of an earlier attempt's end taken off. */
function withoutEnd(row: WorkRow): Omit<WorkRow, "note" | "endedAt" | "startedAt"> {
  const { note: _note, endedAt: _endedAt, startedAt: _startedAt, ...rest } = row
  return rest
}

/** The row begun at `at`: at work, with no end and no note. */
function startedRow(row: WorkRow, at: number): WorkRow {
  return { ...withoutEnd(row), state: "running", startedAt: at }
}

/** The row finished at `at` in `state`, with `note` when there is one. */
function endedRow(
  row: WorkRow,
  ending: { state: WorkRow["state"]; at: number; note: string },
): WorkRow {
  const { note: _note, endedAt: _endedAt, ...rest } = row
  return { ...rest, state: ending.state, endedAt: ending.at, note: bounded(ending.note) }
}

function ofRow(card: WorkCard, id: string, change: (row: WorkRow) => WorkRow): WorkCard {
  return { ...card, rows: withChangedRow(card.rows, id, change) }
}

/** The card with the sub-item `key` named as left out for `reason`, once. */
function withLeft(card: WorkCard, key: string, reason: string): WorkCard {
  const left = card.left ?? []
  if (left.some((entry) => entry.key === key)) {
    return card
  }
  const name = card.rows.find((row) => row.id === taskRowId(key))?.name ?? ""
  const title = name.slice(key.length).trim()
  return { ...card, left: [...left, { key, title, reason: bounded(reason) }] }
}

function afterPhase(card: WorkCard, phase: ItemReadingPhase | undefined): WorkCard {
  if (phase === undefined) {
    return card
  }
  const { note: _note, ...rest } = card
  if (phase.phase === "reading-parts") {
    return { ...rest, stage: phase.phase, note: countOf(phase.parts, "task") }
  }
  if (phase.phase === "ready") {
    return { ...rest, stage: phase.phase, note: bounded(phase.branch) }
  }
  return { ...rest, stage: phase.phase }
}

function afterReader(card: WorkCard, event: ItemReaderEvent, at: number): WorkCard {
  if (event.kind === "item-started") {
    const started = ofRow(card, ITEM_ROW_ID, (row) => startedRow(row, at))
    return { ...started, model: printableStart(event.model, MAX_WORK_TEXT_CHARACTERS) }
  }
  if (event.kind === "item-rereads") {
    return { ...card, note: `${event.used} of ${event.limit} rereads used` }
  }
  if (event.kind === "item-read") {
    const note = `split into ${countOf(event.tasks, "task")}`
    return ofRow(card, ITEM_ROW_ID, (row) => endedRow(row, { state: "done", at, note }))
  }
  if (event.kind === "item-rejected") {
    const note = event.reason
    return ofRow(card, ITEM_ROW_ID, (row) => endedRow(row, { state: "left", at, note }))
  }
  return afterTaskReader(card, event, at)
}

function afterTaskReader(
  card: WorkCard,
  event: Exclude<ItemReaderEvent, { kind: `item-${string}` }>,
  at: number,
): WorkCard {
  if (event.kind === "reader-replaced") {
    let id = ITEM_ROW_ID
    if (event.key !== undefined) {
      id = taskRowId(event.key)
    }
    return ofRow(card, id, (row) => ({ ...row, fresh: true }))
  }
  const id = taskRowId(event.key)
  if (event.kind === "task-again") {
    return ofRow(card, id, (row) => ({ ...withoutEnd(row), state: "queued", again: true }))
  }
  if (event.kind === "task-started") {
    return ofRow(card, id, (row) => startedRow(row, at))
  }
  if (event.kind === "task-read") {
    const note = countOf(event.files, "file")
    return ofRow(card, id, (row) => endedRow(row, { state: "done", at, note }))
  }
  const note = event.reason
  const left = ofRow(card, id, (row) => endedRow(row, { state: "left", at, note }))
  return withLeft(left, event.key, event.reason)
}

/** The card after one phase or reader event at `at`; an event for a row the card lacks changes nothing. */
function reducedReadingCard(card: WorkCard, input: ReadingInput, at: number): WorkCard {
  if (input.kind === "phase") {
    return afterPhase(card, input.phase)
  }
  return afterReader(card, input, at)
}

export type { ReadingInput }
export { ITEM_ROW_ID, readingCard, readingCardId, reducedReadingCard, taskRowId }
