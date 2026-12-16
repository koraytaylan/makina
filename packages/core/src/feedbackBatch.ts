/** One batch of trusted notes, bounded identically at selection and in both role packets. */
import { excerpt } from "./excerpt.ts"
import type { ReviewFeedback, ReviewNote } from "./forge.ts"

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

/**
 * Keep reading from the same cursor while a request spans packets. Recheck the standing
 * request on every look, excluding already answered notes only after judging reviewer intent.
 */
function feedbackBatch(
  feedback: ReviewFeedback,
  after: string | undefined,
  answered: readonly string[] = [],
): ReviewFeedback {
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
    answered: ids,
    outstanding: omitted,
  }
}

export { boundedNotes, feedbackBatch, MAX_ANSWERED_IDS, MAX_FEEDBACK_NOTES }
