/**
 * The shape of a card of work that happens outside a run (the reading of a tracker item, and every
 * operation such as a planning), its bounds and its fail-closed validator. A card is an observation written by the process
 * doing the work and read by a view that may run in another process, so every field is bounded and a
 * text that came from a tracker or a model is one printable line.
 */
import { type OperationDetail, operationIssue } from "./operationShape.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { isTrue, line, oneOf, type Rule, recordIssue, timestamp } from "./shapeRules.ts"

/**
 * What a card is the work of; `operation` is any long work that shows itself. `planning` is written
 * only by earlier versions: it is read so that the next operation removes it.
 */
type WorkCardKind = "reading" | "planning" | "operation"

/** Where one agent's row stands: waiting for a slot, at work, finished well, failed, or left out of the work. */
type WorkRowState = "queued" | "running" | "done" | "failed" | "left"

/** One agent of a card. `fresh`: a fresh reader replaced the first. `again`: its task is read again. */
interface WorkRow {
  id: string
  name: string
  note?: string
  state: WorkRowState
  startedAt?: number
  endedAt?: number
  fresh?: true
  again?: true
}

/** One sub-item of a read item that was left out of its work, with the reason the host keeps. */
interface LeftSubItem {
  key: string
  title: string
  reason: string
}

/** The process that writes a card: a card of a writer that no longer runs is stale. */
interface WorkCardWriter {
  pid: number
  /** When the writing process loaded this module, in milliseconds since the epoch. */
  startedAt: number
}

/** One card of work outside a run. */
interface WorkCard {
  id: string
  kind: WorkCardKind
  /** The key of the tracker item a reading is of. */
  item?: string
  title: string
  stage: string
  note?: string
  model?: string
  startedAt: number
  updatedAt: number
  rows: WorkRow[]
  /** The sub-items a reading left out; absent when none was. */
  left?: LeftSubItem[]
  /** What only an operation's card holds; present exactly for that kind. */
  operation?: OperationDetail
  writer: WorkCardWriter
}

const WORK_CARD_KINDS: readonly WorkCardKind[] = ["reading", "planning", "operation"]
const WORK_ROW_STATES: readonly WorkRowState[] = ["queued", "running", "done", "failed", "left"]

/** Longest card or row id; a card's id names its file. */
const MAX_WORK_ID_CHARACTERS = 120
/** Longest title, name or model a card keeps. */
const MAX_WORK_TEXT_CHARACTERS = 200
/** Longest stage a card keeps. */
const MAX_WORK_STAGE_CHARACTERS = 60
/** Longest note or reason a card keeps. */
const MAX_WORK_NOTE_CHARACTERS = 400
/** Most rows a card keeps: one per agent, the most one reading or planning runs. */
const MAX_WORK_ROWS = 128
/** Most sub-items a card names as left out: the most one item is read with. */
const MAX_WORK_LEFT = 100
/** Longest sub-item key a card keeps. */
const MAX_WORK_KEY_CHARACTERS = 100

const ROW_RULES: readonly Rule[] = [
  { key: "id", required: true, valid: line(MAX_WORK_ID_CHARACTERS), expected: "a short line" },
  { key: "name", required: true, valid: line(MAX_WORK_TEXT_CHARACTERS, true), expected: "a line" },
  { key: "note", required: false, valid: line(MAX_WORK_NOTE_CHARACTERS), expected: "a line" },
  { key: "state", required: true, valid: oneOf(WORK_ROW_STATES), expected: "a row state" },
  { key: "startedAt", required: false, valid: timestamp, expected: "a timestamp" },
  { key: "endedAt", required: false, valid: timestamp, expected: "a timestamp" },
  { key: "fresh", required: false, valid: isTrue, expected: "true" },
  { key: "again", required: false, valid: isTrue, expected: "true" },
]

const LEFT_RULES: readonly Rule[] = [
  { key: "key", required: true, valid: line(MAX_WORK_KEY_CHARACTERS), expected: "a sub-item key" },
  { key: "title", required: true, valid: line(MAX_WORK_TEXT_CHARACTERS, true), expected: "a line" },
  { key: "reason", required: true, valid: line(MAX_WORK_NOTE_CHARACTERS), expected: "a line" },
]

const WRITER_RULES: readonly Rule[] = [
  { key: "pid", required: true, valid: isPositiveSafeInteger, expected: "a process id" },
  { key: "startedAt", required: true, valid: timestamp, expected: "a timestamp" },
]

function listIssue(
  list: unknown,
  rules: readonly Rule[],
  bound: { limit: number; name: string },
): string | undefined {
  if (!Array.isArray(list) || list.length > bound.limit) {
    return `${bound.name} is not a list of at most ${bound.limit} entries`
  }
  return list
    .map((entry, index) => recordIssue(entry, rules, `${bound.name}[${index}]`))
    .find((issue) => issue !== undefined)
}

const CARD_RULES: readonly Rule[] = [
  { key: "id", required: true, valid: line(MAX_WORK_ID_CHARACTERS), expected: "a short line" },
  { key: "kind", required: true, valid: oneOf(WORK_CARD_KINDS), expected: "a card kind" },
  { key: "item", required: false, valid: line(MAX_WORK_KEY_CHARACTERS), expected: "an item key" },
  { key: "title", required: true, valid: line(MAX_WORK_TEXT_CHARACTERS, true), expected: "a line" },
  { key: "stage", required: true, valid: line(MAX_WORK_STAGE_CHARACTERS), expected: "a stage" },
  { key: "note", required: false, valid: line(MAX_WORK_NOTE_CHARACTERS), expected: "a line" },
  { key: "model", required: false, valid: line(MAX_WORK_TEXT_CHARACTERS), expected: "a line" },
  { key: "startedAt", required: true, valid: timestamp, expected: "a timestamp" },
  { key: "updatedAt", required: true, valid: timestamp, expected: "a timestamp" },
  { key: "rows", required: true, valid: Array.isArray, expected: "a list" },
  { key: "left", required: false, valid: Array.isArray, expected: "a list" },
  { key: "operation", required: false, valid: isPlainRecord, expected: "an object" },
  { key: "writer", required: true, valid: isPlainRecord, expected: "an object" },
]

/** The issue of a card's lists and writer, which the flat rules cannot judge. */
function nestedIssue(card: Record<string, unknown>): string | undefined {
  const rows = listIssue(card.rows, ROW_RULES, { limit: MAX_WORK_ROWS, name: "work card.rows" })
  const issues = [recordIssue(card.writer, WRITER_RULES, "work card.writer"), rows]
  if (card.left !== undefined) {
    const bound = { limit: MAX_WORK_LEFT, name: "work card.left" }
    issues.push(listIssue(card.left, LEFT_RULES, bound))
  }
  const found = issues.find((issue) => issue !== undefined)
  if (found !== undefined) {
    return found
  }
  const ids = (card.rows as { id: string }[]).map((row) => row.id)
  if (new Set(ids).size !== ids.length) {
    return "work card.rows holds one id twice"
  }
  return undefined
}

/**
 * Why `value` is not a sound {@link WorkCard}, naming the field and what is wrong with it, or
 * undefined when it is one: every field typed and bounded, every text one printable line, no
 * unknown key, no row id twice, and left-out sub-items only on a reading.
 */
function workCardIssue(value: unknown): string | undefined {
  const issue = recordIssue(value, CARD_RULES, "work card")
  if (issue !== undefined || !isPlainRecord(value)) {
    return issue
  }
  const nested = nestedIssue(value)
  if (nested !== undefined) {
    return nested
  }
  if (value.left !== undefined && value.kind !== "reading") {
    return "work card.left is kept by a reading only"
  }
  if ((value.operation !== undefined) !== (value.kind === "operation")) {
    return "work card.operation is kept by an operation, and by every operation"
  }
  if (value.operation !== undefined) {
    return operationIssue(value.operation)
  }
  return undefined
}

export type { LeftSubItem, WorkCard, WorkCardKind, WorkCardWriter, WorkRow, WorkRowState }
export {
  MAX_WORK_KEY_CHARACTERS,
  MAX_WORK_LEFT,
  MAX_WORK_NOTE_CHARACTERS,
  MAX_WORK_ROWS,
  MAX_WORK_STAGE_CHARACTERS,
  MAX_WORK_TEXT_CHARACTERS,
  workCardIssue,
}
