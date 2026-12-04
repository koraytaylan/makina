/** The trusted review feedback of one GitHub pull request: its reviews, review comments and conversation comments. */
import { compareCodeUnits } from "./compare.ts"
import { excerpt } from "./excerpt.ts"
import { AUTHOR_ASSOCIATION_KEY, CREATED_AT_KEY, SUBMITTED_AT_KEY } from "./externalKeys.ts"
import type { FeedbackRead, ReviewFeedback, ReviewNote } from "./forge.ts"
import {
  type GithubApi,
  type GithubListing,
  optionalReplyString,
  replyInteger,
  replyRecord,
  replyString,
  replyTime,
  truncatedListing,
} from "./githubApi.ts"

/** Cap on one note's body, in UTF-16 code units. */
const MAX_NOTE_CHARACTERS = 4000
/** Cap on the notes one feedback read returns; the newest are kept and older ones dropped. */
const MAX_NOTES = 50

/**
 * The `author_association` values of people the repository's owners chose: its owner, a member of the
 * organization that owns it, and an invited collaborator. GitHub reports no finer permission here, so
 * an organization member counts even where their own access to this repository is read-only.
 */
const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"])
/** The account type GitHub gives an app or bot. */
const BOT_TYPE = "Bot"
/** The review states that set a reviewer's standing; a comments-only review sets none. */
const DECISIVE_STATES: ReadonlySet<string> = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"])
/** The review state that asks for changes. */
const CHANGES_REQUESTED_STATE = "CHANGES_REQUESTED"
/** The state of a review not yet submitted, which has no submission time and is not feedback. */
const PENDING_STATE = "PENDING"

/** One review or comment as read, before the trust and cursor rules apply. */
interface Activity {
  readonly note: ReviewNote
  /** Set when its author is a trusted person, not a bot. */
  readonly trusted: boolean
  /** A review's state; undefined for a comment. */
  readonly state?: string
}

/** The author's login when the entry is a trusted person's, else undefined. */
function trustedAuthor(record: Record<string, unknown>, subject: string): string | undefined {
  const association = replyString(record, AUTHOR_ASSOCIATION_KEY, subject, "an author association")
  if (record.user === null) {
    return undefined
  }
  const user = replyRecord(record.user, subject, "an author")
  const login = replyString(user, "login", subject, "an author login")
  const type = replyString(user, "type", subject, "an author type")
  if (!TRUSTED_ASSOCIATIONS.has(association) || type === BOT_TYPE) {
    return undefined
  }
  return login
}

function activity(
  record: Record<string, unknown>,
  id: string,
  at: string,
  subject: string,
): Activity {
  const body = optionalReplyString(record, "body", subject, "a body") ?? ""
  const author = trustedAuthor(record, subject)
  const note: ReviewNote = { id, author: author ?? "", at, body }
  return { note, trusted: author !== undefined }
}

/** A submitted review; a pending one is not feedback and is left out. */
function reviewActivity(value: unknown, subject: string): Activity | undefined {
  const record = replyRecord(value, subject, "a review")
  const state = replyString(record, "state", subject, "a review state")
  if (state === PENDING_STATE) {
    return undefined
  }
  const id = `review:${replyInteger(record, "id", subject, "a review id")}`
  const at = replyTime(record, SUBMITTED_AT_KEY, subject, "a review submission time")
  return { ...activity(record, id, at, subject), state }
}

/** A comment on a line; `line` is the head commit's, left unset when the comment is outdated. */
function reviewCommentActivity(value: unknown, subject: string): Activity {
  const record = replyRecord(value, subject, "a review comment")
  const id = `review-comment:${replyInteger(record, "id", subject, "a review comment id")}`
  const at = replyTime(record, CREATED_AT_KEY, subject, "a review comment creation time")
  const read = activity(record, id, at, subject)
  let note: ReviewNote = { ...read.note, file: replyString(record, "path", subject, "a file path") }
  if (record.line !== null && record.line !== undefined) {
    note = { ...note, line: replyInteger(record, "line", subject, "a line number") }
  }
  return { ...read, note }
}

/** The id of the note a conversation comment is, which a comment the host posted is known by. */
function commentNoteId(record: Record<string, unknown>, subject: string): string {
  return `comment:${replyInteger(record, "id", subject, "a comment id")}`
}

function commentActivity(value: unknown, subject: string): Activity {
  const record = replyRecord(value, subject, "a comment")
  const id = commentNoteId(record, subject)
  const at = replyTime(record, CREATED_AT_KEY, subject, "a comment creation time")
  return activity(record, id, at, subject)
}

/** Whether `at` is after the cursor; every time is GitHub's ISO 8601 UTC text. */
function isAfter(at: string, after: string | undefined): boolean {
  return after === undefined || at > after
}

/** Whether a trusted reviewer's latest decisive review asks for changes after the cursor. */
function changesRequested(reviews: readonly Activity[], after: string | undefined): boolean {
  const standing = new Map<string, Activity>()
  for (const review of reviews) {
    if (review.trusted && review.state !== undefined && DECISIVE_STATES.has(review.state)) {
      standing.set(review.note.author, review)
    }
  }
  return [...standing.values()].some(
    (review) => review.state === CHANGES_REQUESTED_STATE && isAfter(review.note.at, after),
  )
}

function byTimeThenId(left: ReviewNote, right: ReviewNote): number {
  return compareCodeUnits(left.at, right.at) || compareCodeUnits(left.id, right.id)
}

/**
 * The trusted notes after the cursor that the host did not post itself, oldest first, the newest
 * MAX_NOTES of them, each body capped.
 */
function trustedNotes(
  read: readonly Activity[],
  { after, own }: FeedbackRead,
): readonly ReviewNote[] {
  const posted = new Set(own)
  const notes = read
    .filter(({ note, trusted }) => trusted && isAfter(note.at, after))
    .filter(({ note }) => note.body.trim() !== "" && !posted.has(note.id))
    .map(({ note }) => ({ ...note, body: excerpt(note.body, MAX_NOTE_CHARACTERS) }))
    .sort(byTimeThenId)
  return notes.slice(-MAX_NOTES)
}

/** The greatest time read, or `after` when nothing newer was read. */
function nextCursor(read: readonly Activity[], after: string | undefined): string | undefined {
  return read.reduce<string | undefined>((cursor, { note }) => {
    if (isAfter(note.at, cursor)) {
      return note.at
    }
    return cursor
  }, after)
}

/** Every entry of a listing feedback needs whole: a truncated one would hide the newest. */
function wholeListing(listing: GithubListing, subject: string): readonly unknown[] {
  if (listing.truncated) {
    throw truncatedListing(subject)
  }
  return listing.items
}

/**
 * The trusted feedback of pull request `number` after `past.after`, without the comments `past.own`
 * names, which the host posted itself. Comments are listed with `since`, which filters by update
 * time, so each is still judged by its creation time here. The cursor moves past everything read,
 * trusted or not, so untrusted activity is not read again on the next look.
 */
async function githubFeedback(
  api: GithubApi,
  number: number,
  past: FeedbackRead,
  signal: AbortSignal | undefined,
): Promise<ReviewFeedback> {
  const { after } = past
  const subjects = {
    reviews: `the reviews of pull request ${number}`,
    lineComments: `the review comments of pull request ${number}`,
    comments: `the comments of pull request ${number}`,
  }
  let since: Record<string, string> = {}
  if (after !== undefined) {
    since = { since: after }
  }
  const [reviews, lineComments, comments] = await Promise.all([
    api.list(`/pulls/${number}/reviews`, {}, subjects.reviews, signal),
    api.list(`/pulls/${number}/comments`, since, subjects.lineComments, signal),
    api.list(`/issues/${number}/comments`, since, subjects.comments, signal),
  ])
  const reviewRead = wholeListing(reviews, subjects.reviews)
    .map((value) => reviewActivity(value, subjects.reviews))
    .filter((review) => review !== undefined)
  const read = [
    ...reviewRead,
    ...wholeListing(lineComments, subjects.lineComments).map((value) =>
      reviewCommentActivity(value, subjects.lineComments),
    ),
    ...wholeListing(comments, subjects.comments).map((value) =>
      commentActivity(value, subjects.comments),
    ),
  ]
  return {
    changesRequested: changesRequested(reviewRead, after),
    notes: trustedNotes(read, past),
    cursor: nextCursor(read, after),
  }
}

export { commentNoteId, githubFeedback, MAX_NOTE_CHARACTERS, MAX_NOTES }
