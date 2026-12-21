/**
 * A task card's log: the newest lines of what its task reports, a stage change, a gate's live
 * output or a gate queued for a free slot, each with the glyph that says what it is. The stage
 * record keeps it per task and both hosts' cards draw it, so the lines are built here once.
 */

import { codePointPrefix } from "./excerpt.ts"
import type { TaskStageEvent } from "./factoryTypes.ts"
import { isFiniteNumber, isPlainRecord } from "./record.ts"

/** Lines a card keeps; a card shows the newest {@link MAX_CARD_LOG_LINES} of them. */
const MAX_TASK_LOG_LINES = 12

/** Lines a card draws under its stage, newest last. */
const MAX_CARD_LOG_LINES = 5

/** Characters of one log line a record or a card keeps. */
const MAX_TASK_LOG_CHARACTERS = 160

/** The newest log lines a task exposes. Disk storage can hold up to one more segment. */
const MAX_TASK_LOG_FILE_LINES = 1000

/** Characters of one line of a task's full log file, which keeps more of a gate's output than a card. */
const MAX_TASK_LOG_FILE_CHARACTERS = 500

/** What a log line reports: a stage change, a gate's output line, or a gate waiting for a slot. */
type TaskLogKind = "stage" | "output" | "queued"

/** One line of a task's log. */
interface TaskLogLine {
  readonly kind: TaskLogKind
  readonly text: string
  readonly at: number
}

/** The glyph each kind is drawn with, at the start of its line. */
const TASK_LOG_GLYPHS: Readonly<Record<TaskLogKind, string>> = {
  stage: "›",
  output: "$",
  queued: "⧗",
}

/**
 * The line a stage event adds to its task's log: a gate's output and queueing name their text, a stage its name and note.
 * `maxCharacters` bounds the text; a card keeps {@link MAX_TASK_LOG_CHARACTERS} of it, a full log {@link MAX_TASK_LOG_FILE_CHARACTERS}.
 */
function taskLogLineOf(
  event: Pick<TaskStageEvent, "stage" | "note" | "logKind" | "at">,
  maxCharacters: number = MAX_TASK_LOG_CHARACTERS,
): TaskLogLine {
  const kind = event.logKind ?? "stage"
  let text = event.note ?? event.stage
  if (kind === "stage" && event.note !== undefined) {
    text = `${event.stage} · ${event.note}`
  }
  return { kind, text: codePointPrefix(text, maxCharacters), at: event.at }
}

/** The line a notice of a role's turn adds to its task's log. */
function taskNoticeLine(
  event: { notice: string; at: number },
  maxCharacters: number = MAX_TASK_LOG_CHARACTERS,
): TaskLogLine {
  return { kind: "stage", text: codePointPrefix(event.notice, maxCharacters), at: event.at }
}

/** Whether `value` is a log line this module wrote, with text no longer than a full log keeps. */
function isTaskLogLine(value: unknown): value is TaskLogLine {
  return (
    isPlainRecord(value) &&
    (value.kind === "stage" || value.kind === "output" || value.kind === "queued") &&
    typeof value.text === "string" &&
    value.text.length <= MAX_TASK_LOG_FILE_CHARACTERS * 2 &&
    isFiniteNumber(value.at)
  )
}

/** `log` with `line` appended, keeping the newest {@link MAX_TASK_LOG_LINES}. */
function appendTaskLog(
  log: readonly TaskLogLine[] | undefined,
  line: TaskLogLine,
): readonly TaskLogLine[] {
  return [...(log ?? []), line].slice(-MAX_TASK_LOG_LINES)
}

/** The lines a card draws: the newest {@link MAX_CARD_LOG_LINES} of `log`. */
function shownTaskLog(log: readonly TaskLogLine[] | undefined): readonly TaskLogLine[] {
  return (log ?? []).slice(-MAX_CARD_LOG_LINES)
}

export type { TaskLogKind, TaskLogLine }
export {
  appendTaskLog,
  isTaskLogLine,
  MAX_CARD_LOG_LINES,
  MAX_TASK_LOG_CHARACTERS,
  MAX_TASK_LOG_FILE_CHARACTERS,
  MAX_TASK_LOG_FILE_LINES,
  MAX_TASK_LOG_LINES,
  shownTaskLog,
  TASK_LOG_GLYPHS,
  taskLogLineOf,
  taskNoticeLine,
}
