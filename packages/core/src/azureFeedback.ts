/**
 * The trusted review feedback of an Azure DevOps pull request: its comment threads read after a cursor,
 * by the reviewers the settings name, and the guard of the comment a post answers with.
 */
import {
  type AzureCall,
  type AzureRepositoryConnection,
  azureGet,
  pageEntries,
  pullRequestId,
  replyFailure,
  repositoryUrl,
} from "./azureApi.ts"
import { compareCodeUnits } from "./compare.ts"
import { asRefusal } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { feedbackBatch, unreadFeedback } from "./feedbackBatch.ts"
import type { FeedbackRead, ReviewFeedback, ReviewNote } from "./forge.ts"
import { utcTimestamp } from "./gitlabNotes.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"

/** Cap on one note's text in the feedback. */
const MAX_NOTE_CHARACTERS = 4000
/** The type of a comment a person wrote; system and code change comments are never feedback. */
const TEXT_COMMENT = "text"
/** The statuses of a thread that waits on a resolution. */
const UNRESOLVED_STATUSES: ReadonlySet<string> = new Set(["active", "pending"])
/** The leading slashes of the file path a thread context names. */
const LEADING_SLASHES = /^\/+/u

/** One comment a person wrote, as the feedback reads it. */
interface AzureNote {
  /** `<thread id>:<comment id>`, the id the feedback and a post name the comment by. */
  readonly id: string
  readonly threadId: number
  readonly commentId: number
  readonly author: string
  /** ISO 8601 UTC, ending in `Z`, so text comparison orders it. */
  readonly at: string
  readonly body: string
  /** Whether the comment's thread waits on a resolution. */
  readonly unresolved: boolean
  readonly file?: string
  readonly line?: number
}

/** The id by which the feedback names the comment `commentId` of the thread `threadId`. */
function commentName(threadId: number, commentId: number): string {
  return `${threadId}:${commentId}`
}

/** The id of the comment Azure DevOps answered a new thread with, as the feedback names that comment. */
function postedCommentId(reply: unknown, subject: string): string {
  if (!(isPlainRecord(reply) && isPositiveSafeInteger(reply.id))) {
    throw replyFailure(subject, "without the thread's id")
  }
  const { comments } = reply
  if (!Array.isArray(comments)) {
    throw replyFailure(subject, "without the comment's id")
  }
  const [first] = comments
  if (!(isPlainRecord(first) && isPositiveSafeInteger(first.id))) {
    throw replyFailure(subject, "without the comment's id")
  }
  return commentName(reply.id, first.id)
}

/** The new-version file and line a thread context names; neither for a thread on no file. */
function threadPlace(
  value: unknown,
  subject: string,
): { readonly file?: string; readonly line?: number } {
  if (value === undefined || value === null) {
    return {}
  }
  if (!isPlainRecord(value)) {
    throw replyFailure(subject, "with a thread context that is not an object")
  }
  const path = value.filePath
  if (path === undefined || path === null) {
    return {}
  }
  if (typeof path !== "string") {
    throw replyFailure(subject, "with a thread context without its file")
  }
  const file = path.replace(LEADING_SLASHES, () => "")
  if (file === "") {
    throw replyFailure(subject, "with a thread context without its file")
  }
  const start = value.rightFileStart
  if (start === undefined || start === null) {
    return { file }
  }
  if (!isPlainRecord(start)) {
    throw replyFailure(subject, "with a thread context whose line is not a line number")
  }
  if (start.line === 0) {
    return { file }
  }
  if (!isPositiveSafeInteger(start.line)) {
    throw replyFailure(subject, "with a thread context whose line is not a line number")
  }
  return { file, line: start.line }
}

/** Whether `flag` marks its record deleted; a flag that is present must be true or false. */
function isDeleted(flag: unknown, subject: string, record: string): boolean {
  if (flag !== undefined && flag !== null && typeof flag !== "boolean") {
    throw replyFailure(subject, `with ${record} whose deleted flag is not true or false`)
  }
  return flag === true
}

/** The note a person wrote in the thread `threadId`, or undefined for a system, code change or deleted comment, or a blank one. */
function parseComment(
  value: unknown,
  thread: { readonly id: number; readonly unresolved: boolean },
  place: { readonly file?: string; readonly line?: number },
  subject: string,
): AzureNote | undefined {
  if (!isPlainRecord(value) || typeof value.commentType !== "string") {
    throw replyFailure(subject, `with a comment of the thread ${thread.id} without its type`)
  }
  if (value.commentType !== TEXT_COMMENT || isDeleted(value.isDeleted, subject, "a comment")) {
    return undefined
  }
  const { id, author, content } = value
  if (!isPositiveSafeInteger(id)) {
    throw replyFailure(subject, `with a comment of the thread ${thread.id} without its id`)
  }
  const name = commentName(thread.id, id)
  if (!isPlainRecord(author)) {
    throw replyFailure(subject, `with the comment ${name} without its author's unique name`)
  }
  const { uniqueName } = author
  if (uniqueName !== undefined && uniqueName !== null && typeof uniqueName !== "string") {
    throw replyFailure(subject, `with the comment ${name} without its author's unique name`)
  }
  let at: string | undefined
  if (typeof value.publishedDate === "string") {
    at = utcTimestamp(value.publishedDate)
  }
  if (at === undefined) {
    throw replyFailure(subject, `with the comment ${name} without an ISO 8601 publication time`)
  }
  if (typeof content !== "string") {
    throw replyFailure(subject, `with the comment ${name} without its text`)
  }
  if (content.trim() === "") {
    return undefined
  }
  return {
    id: name,
    threadId: thread.id,
    commentId: id,
    author: uniqueName ?? "",
    at,
    body: content,
    unresolved: thread.unresolved,
    ...place,
  }
}

/** The notes of every thread of one listing, or the failure naming the field a thread or comment lacks. */
function parseThreads(entries: readonly unknown[], subject: string): AzureNote[] {
  return entries.flatMap((entry) => {
    if (!(isPlainRecord(entry) && Array.isArray(entry.comments))) {
      throw replyFailure(subject, "with a thread without its comments")
    }
    if (!isPositiveSafeInteger(entry.id)) {
      throw replyFailure(subject, "with a thread without its id")
    }
    const { status } = entry
    if (status !== undefined && status !== null && typeof status !== "string") {
      throw replyFailure(subject, `with the thread ${entry.id} whose status is not text`)
    }
    if (isDeleted(entry.isDeleted, subject, `the thread ${entry.id}`)) {
      return []
    }
    const thread = {
      id: entry.id,
      unresolved: UNRESOLVED_STATUSES.has(status?.toLowerCase() ?? ""),
    }
    const place = threadPlace(entry.threadContext, subject)
    return entry.comments.flatMap(
      (value: unknown) => parseComment(value, thread, place, subject) ?? [],
    )
  })
}

function reviewNote(note: AzureNote): ReviewNote {
  const quoted: ReviewNote = {
    id: note.id,
    author: note.author,
    at: note.at,
    body: excerpt(note.body, MAX_NOTE_CHARACTERS),
  }
  if (note.file === undefined) {
    return quoted
  }
  if (note.line === undefined) {
    return { ...quoted, file: note.file }
  }
  return { ...quoted, file: note.file, line: note.line }
}

function byTime(left: AzureNote, right: AzureNote): number {
  return (
    compareCodeUnits(left.at, right.at) ||
    left.threadId - right.threadId ||
    left.commentId - right.commentId
  )
}

/** `after` in UTC, or a refusal when the cursor given is no ISO 8601 time. */
function cursorTime(after: string | undefined): string | undefined {
  if (after === undefined) {
    return undefined
  }
  const time = utcTimestamp(after)
  if (time === undefined) {
    throw new Error(asRefusal("the Azure DevOps feedback cursor is not an ISO 8601 time"))
  }
  return time
}

/** The latest of `times` when it is after `after`, else `after` as given. */
function nextCursor(times: readonly string[], after: string | undefined): string | undefined {
  const since = cursorTime(after)
  const latest = times.reduce<string | undefined>((found, time) => {
    if (found === undefined || compareCodeUnits(time, found) > 0) {
      return time
    }
    return found
  }, since)
  if (latest === since) {
    return after
  }
  return latest
}

/** The unique names of `reviewers`, lower-cased for the case-insensitive comparison an author is trusted by. */
function trustedReviewers(reviewers: readonly string[]): ReadonlySet<string> {
  return new Set(reviewers.map((name) => name.trim().toLowerCase()).filter((name) => name !== ""))
}

/**
 * The trusted feedback of the pull request `number` after `after`. Azure DevOps does not say who may
 * write to a repository, so only a person whose unique name `trusted` holds is believed, and with none
 * nothing is read at all. System and code change comments, deleted and blank ones, and the comments
 * `own` names, which the host posted itself, are never feedback. Changes are requested by a trusted
 * comment after the cursor in an unresolved (`active` or `pending`) thread. At most one packet of
 * notes are answered, oldest first. The cursor covers every comment by a person read, trusted or not.
 */
async function azureFeedback(
  call: AzureCall<AzureRepositoryConnection>,
  trusted: ReadonlySet<string>,
  number: number,
  past: FeedbackRead,
): Promise<ReviewFeedback> {
  const { after, own } = past
  const id = pullRequestId(number)
  const since = cursorTime(after)
  const unread = unreadFeedback(since, past.boundary)
  if (trusted.size === 0) {
    return { changesRequested: false, notes: [], cursor: after }
  }
  const subject = `the threads of the pull request ${id}`
  const reply = await azureGet(call, repositoryUrl(call.connection, `/pullrequests/${id}/threads`))
  const read = parseThreads(pageEntries(reply, subject), subject)
  const posted = new Set(own)
  const kept = read
    .filter((note) => unread(note.at, note.id))
    .filter((note) => !posted.has(note.id))
    .filter((note) => trusted.has(note.author.toLowerCase()))
    .sort(byTime)
  return feedbackBatch(
    {
      changesRequested: kept.some((note) => note.unresolved),
      notes: kept.map(reviewNote),
      cursor: nextCursor(
        read.map((note) => note.at),
        after,
      ),
    },
    past,
    read,
  )
}

export { azureFeedback, MAX_NOTE_CHARACTERS, postedCommentId, trustedReviewers }
