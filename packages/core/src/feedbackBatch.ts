/** One batch of trusted notes, bounded identically at selection and in both role packets. */
import { excerpt } from "./excerpt.ts"
import type { FeedbackRead, ReviewFeedback, ReviewNote } from "./forge.ts"

const MAX_FEEDBACK_NOTES = 50
/** Limit distinct answers retained while a batch is unfinished. */
const MAX_ANSWERED_IDS = 4096

/** Longest note body the packets quote; a forge's own cap is larger. */
const MAX_QUOTED_NOTE_CHARACTERS = 2000
/** Longest author name the packets quote. */
const MAX_QUOTED_AUTHOR_CHARACTERS = 100
/** Longest file path of a line comment the packets quote. */
const MAX_QUOTED_FILE_CHARACTERS = 300
/** Longest quoted feedback, as JSON; the notes past it are counted, never quoted. */
const MAX_QUOTED_FEEDBACK_CHARACTERS = 24_000

/** One note as the packets quote it: its author, its file and line when it has them, and its body. */
interface QuotedNote {
  author: string
  file?: string
  line?: number
  body: string
}

/** `note` as quoted, each field bounded. */
function quotedNote(note: ReviewNote): QuotedNote {
  const quoted: QuotedNote = {
    author: excerpt(note.author, MAX_QUOTED_AUTHOR_CHARACTERS),
    body: excerpt(note.body, MAX_QUOTED_NOTE_CHARACTERS),
  }
  if (note.file !== undefined) {
    quoted.file = excerpt(note.file, MAX_QUOTED_FILE_CHARACTERS)
  }
  if (note.line !== undefined) {
    quoted.line = note.line
  }
  return quoted
}

/**
 * The notes, oldest first, as many as fit {@link MAX_QUOTED_FEEDBACK_CHARACTERS}, and how many did
 * not fit.
 */
function boundedNotes(notes: readonly ReviewNote[]): { notes: QuotedNote[]; omitted: number } {
  let used = 0
  const kept = notes
    .slice(0, MAX_FEEDBACK_NOTES)
    .map(quotedNote)
    .filter((note) => {
      used += JSON.stringify(note).length
      return used <= MAX_QUOTED_FEEDBACK_CHARACTERS
    })
  return { notes: kept, omitted: notes.length - kept.length }
}

/** A legacy cursor excluded its whole timestamp. New ones exclude only the IDs already read there. */
function unreadFeedback(since: string | undefined, boundary: readonly string[] | undefined) {
  const seen = new Set(boundary)
  return (at: string, id: string) =>
    since === undefined || at > since || (at === since && boundary !== undefined && !seen.has(id))
}

/** Keep IDs even when the forge no longer lists a previously judged event at this timestamp. */
function cursorBoundary(
  cursor: string | undefined,
  past: FeedbackRead,
  events: readonly Pick<ReviewNote, "id" | "at">[],
): readonly string[] | undefined {
  if (cursor === undefined || (cursor === past.after && past.boundary === undefined)) {
    return
  }
  const seen = new Set<string>()
  if (cursor === past.after) {
    for (const id of past.boundary ?? []) {
      seen.add(id)
    }
  }
  for (const event of events) {
    if (event.at === cursor) {
      seen.add(event.id)
    }
  }
  if (seen.size > MAX_ANSWERED_IDS) {
    throw new Error(
      `Review feedback has more than ${MAX_ANSWERED_IDS} events at one timestamp. No round was started. Resolve the remaining feedback on the request.`,
    )
  }
  if (seen.size > 0) {
    return [...seen]
  }
}

/**
 * Keep reading from the same cursor while a request spans packets. Recheck the standing
 * request on every look, excluding already answered notes only after judging reviewer intent.
 */
function feedbackBatch(
  feedback: ReviewFeedback,
  past: FeedbackRead,
  events: readonly Pick<ReviewNote, "id" | "at">[],
): ReviewFeedback {
  const { after, answered = [] } = past
  const seen = new Set(answered)
  const pending = feedback.notes.filter((note) => {
    if (seen.has(note.id)) {
      return false
    }
    seen.add(note.id)
    return true
  })
  const { omitted } = boundedNotes(pending)
  if (omitted === 0) {
    return {
      ...feedback,
      boundary: cursorBoundary(feedback.cursor, past, events),
      notes: pending,
      changesRequested: feedback.changesRequested && (answered.length === 0 || pending.length > 0),
    }
  }
  const notes = pending.slice(0, pending.length - omitted)
  const ids = [...answered, ...notes.map((note) => note.id)]
  if (ids.length > MAX_ANSWERED_IDS) {
    throw new Error(
      `Review feedback exceeds the limit of ${MAX_ANSWERED_IDS} answered notes in an unfinished batch. No round was started. Resolve the remaining feedback on the request.`,
    )
  }
  return {
    changesRequested: feedback.changesRequested,
    notes,
    cursor: after,
    boundary: past.boundary,
    answered: ids,
    outstanding: omitted,
  }
}

export { boundedNotes, feedbackBatch, MAX_ANSWERED_IDS, MAX_FEEDBACK_NOTES, unreadFeedback }
