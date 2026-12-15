/**
 * The guards of a GitLab merge request's discussions and notes, the UTC form of GitLab's timestamps,
 * and the form in which a text is given to GitLab so none of its lines is a quick action.
 */
import {
  CREATED_AT_KEY,
  NEW_LINE_KEY,
  NEW_PATH_KEY,
  OLD_LINE_KEY,
  OLD_PATH_KEY,
} from "./externalKeys.ts"
import { replyFailure } from "./gitlabApi.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"

/** One note a person wrote in a discussion, as the feedback reads it. */
interface GitlabNote {
  readonly id: number
  readonly authorId: number
  readonly author: string
  /** ISO 8601 UTC, ending in `Z`, so text comparison orders it. */
  readonly at: string
  readonly body: string
  /** Whether the note opens a thread that can be resolved and is not resolved yet. */
  readonly unresolved: boolean
  readonly file?: string
  readonly line?: number
}

/** One discussion: its notes by people, system notes left out, and whether it waits on a resolution. */
interface GitlabDiscussion {
  readonly notes: readonly GitlabNote[]
  /** Whether at least one note is resolvable and not every resolvable note is resolved. */
  readonly unresolved: boolean
}

/** An ISO 8601 date and time with seconds, optional fractions and a `Z` or `±hh:mm` offset. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u

/** `text` as an ISO 8601 UTC time ending in `Z`, or undefined when it is not an ISO 8601 time. */
function utcTimestamp(text: string): string | undefined {
  if (!ISO_TIMESTAMP.test(text)) {
    return undefined
  }
  const time = new Date(text)
  if (Number.isNaN(time.getTime())) {
    return undefined
  }
  return time.toISOString()
}

/** The file and line a diff note's position names (falling back to `old_path`/`old_line`); neither for a note on no diff line. */
function notePlace(
  value: unknown,
  subject: string,
): { readonly file?: string; readonly line?: number } {
  if (value === undefined || value === null) {
    return {}
  }
  if (!isPlainRecord(value)) {
    throw replyFailure(subject, "with a diff note position that is not an object")
  }
  let file = value[NEW_PATH_KEY]
  let line = value[NEW_LINE_KEY]
  if (typeof file !== "string" || file === "") {
    file = value[OLD_PATH_KEY]
    if (line === undefined || line === null) {
      line = value[OLD_LINE_KEY]
    }
  }
  if (typeof file !== "string" || file === "") {
    throw replyFailure(subject, "with a diff note position without its file")
  }
  if (line === undefined || line === null) {
    return { file }
  }
  if (!isPositiveSafeInteger(line)) {
    throw replyFailure(subject, "with a diff note position whose line is not a line number")
  }
  return { file, line }
}

/** Whether a resolvable note waits on a resolution; GitLab names `resolved` only on resolvable notes. */
function noteUnresolved(note: Record<string, unknown>, subject: string): boolean {
  const { resolvable, resolved } = note
  if (typeof resolvable !== "boolean") {
    throw replyFailure(subject, "with a note without its resolvable flag")
  }
  if (!resolvable) {
    return false
  }
  if (typeof resolved !== "boolean") {
    throw replyFailure(subject, "with a resolvable note without its resolved flag")
  }
  return !resolved
}

/** The note a person wrote, or undefined for a system note, which is never feedback. */
function parseNote(value: unknown, subject: string): GitlabNote | undefined {
  if (!isPlainRecord(value) || typeof value.system !== "boolean") {
    throw replyFailure(subject, "with a note without its system flag")
  }
  if (value.system) {
    return undefined
  }
  const { id, author, body } = value
  if (!isPositiveSafeInteger(id)) {
    throw replyFailure(subject, "with a note without its id")
  }
  if (!(isPlainRecord(author) && isPositiveSafeInteger(author.id))) {
    throw replyFailure(subject, `with the note ${id} without its author`)
  }
  if (typeof author.username !== "string" || author.username === "") {
    throw replyFailure(subject, `with the note ${id} without its author's user name`)
  }
  const created = value[CREATED_AT_KEY]
  let at: string | undefined
  if (typeof created === "string") {
    at = utcTimestamp(created)
  }
  if (at === undefined) {
    throw replyFailure(subject, `with the note ${id} without an ISO 8601 creation time`)
  }
  if (typeof body !== "string") {
    throw replyFailure(subject, `with the note ${id} without its text`)
  }
  const unresolved = noteUnresolved(value, subject)
  const place = notePlace(value.position, subject)
  return { id, authorId: author.id, author: author.username, at, body, unresolved, ...place }
}

/** The id of the note GitLab answered a post with, as the feedback names that note. */
function postedNoteId(reply: unknown, subject: string): string {
  if (!(isPlainRecord(reply) && isPositiveSafeInteger(reply.id))) {
    throw replyFailure(subject, "without the note's id")
  }
  return noteName(reply.id)
}

/** The id by which the feedback names the note GitLab numbers `id`. */
function noteName(id: number): string {
  return String(id)
}

/** The start of a line GitLab reads as a quick action: a slash, after spaces or tabs at most. */
const QUICK_ACTION_START = /^(?<indent>[ \t]*)\//gmu

/**
 * `text` as a note or a description may hold it. GitLab runs a line that starts with `/` as a quick
 * action (`/merge`, `/close`, `/assign`) with the rights of the token that posted it, also through
 * its API. Each such slash is escaped, which GitLab shows as the slash alone, so the text reads the
 * same and no line of it, a role's words included, is ever a command.
 */
function withoutQuickActions(text: string): string {
  return text.replace(QUICK_ACTION_START, (_line, indent: string) => `${indent}\\/`)
}

/** The discussions of one listing, each with its notes by people, or the failure naming the field it lacks. */
function parseDiscussions(entries: readonly unknown[], subject: string): GitlabDiscussion[] {
  return entries.map((entry) => {
    if (!(isPlainRecord(entry) && Array.isArray(entry.notes))) {
      throw replyFailure(subject, "with a discussion without its notes")
    }
    const notes = entry.notes.flatMap((note: unknown) => parseNote(note, subject) ?? [])
    return { notes, unresolved: notes.some((note) => note.unresolved) }
  })
}

export type { GitlabDiscussion, GitlabNote }
export { noteName, parseDiscussions, postedNoteId, utcTimestamp, withoutQuickActions }
