/** The trusted review feedback of one GitHub pull request: its reviews, review comments and conversation comments. */
import { compareCodeUnits } from "./compare.ts"
import { excerpt } from "./excerpt.ts"
import { CREATED_AT_KEY, PULL_REQUEST_REVIEW_ID_KEY, SUBMITTED_AT_KEY } from "./externalKeys.ts"
import { feedbackBatch, unreadFeedback } from "./feedbackBatch.ts"
import { askedAuthors, judgedTimes, requestedByTrusted } from "./feedbackLookupCap.ts"
import type { FeedbackRead, ReviewFeedback, ReviewNote } from "./forge.ts"
import { trustedAuthors } from "./forgeGithubTrust.ts"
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
import { chosenAuthor } from "./githubAuthor.ts"
import { mapBounded } from "./sequential.ts"

/** Cap on one note's body, in UTF-16 code units. */
const MAX_NOTE_CHARACTERS = 4000
/**
 * Guard against GitHub's 1-second timestamp truncation: open/no-change polls never advance their
 * cursor into the most recent 2 seconds, so another event posted in the same second is never skipped.
 */
const CURSOR_SETTLE_MS = 2000

/** The review states that set a reviewer's standing; a comments-only review sets none. */
const DECISIVE_STATES: ReadonlySet<string> = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"])
/** The review state that asks for changes. */
const CHANGES_REQUESTED_STATE = "CHANGES_REQUESTED"
/** The state of a review not yet submitted, which has no submission time and is not feedback. */
const PENDING_STATE = "PENDING"

/** One review or comment as read, before the trust and cursor rules apply. */
interface Activity {
  /** Its `author` is empty unless a person the repository's owners chose wrote it. */
  readonly note: ReviewNote
  /** A review's state; undefined for a comment. */
  readonly state?: string
}

function activity(
  record: Record<string, unknown>,
  id: string,
  at: string,
  subject: string,
): Activity {
  const body = optionalReplyString(record, "body", subject, "a body") ?? ""
  return { note: { id, author: chosenAuthor(record, subject) ?? "", at, body } }
}

/** The id of the note a review is, which its line comments find its submission time by. */
function reviewNoteId(id: number): string {
  return `review:${id}`
}

/** A submitted review; a pending one is not feedback and is left out. */
function reviewActivity(value: unknown, subject: string): Activity | undefined {
  const record = replyRecord(value, subject, "a review")
  const state = replyString(record, "state", subject, "a review state")
  if (state === PENDING_STATE) {
    return undefined
  }
  const id = reviewNoteId(replyInteger(record, "id", subject, "a review id"))
  const at = replyTime(record, SUBMITTED_AT_KEY, subject, "a review submission time")
  return { ...activity(record, id, at, subject), state }
}

/**
 * When a line comment was given: the submission time of its review among `submitted`, since GitHub
 * keeps the time a comment was drafted as its creation time; its creation time when no listed review
 * is its own.
 */
function lineCommentTime(
  record: Record<string, unknown>,
  subject: string,
  submitted: ReadonlyMap<string, string>,
): string {
  const created = replyTime(record, CREATED_AT_KEY, subject, "a review comment creation time")
  const review = record[PULL_REQUEST_REVIEW_ID_KEY]
  if (review === null || review === undefined) {
    return created
  }
  const id = replyInteger(record, PULL_REQUEST_REVIEW_ID_KEY, subject, "a review id")
  return submitted.get(reviewNoteId(id)) ?? created
}

/** A comment on a line; `line` is the head commit's, left unset when the comment is outdated. */
function reviewCommentActivity(
  value: unknown,
  subject: string,
  submitted: ReadonlyMap<string, string>,
): Activity {
  const record = replyRecord(value, subject, "a review comment")
  const id = `review-comment:${replyInteger(record, "id", subject, "a review comment id")}`
  const at = lineCommentTime(record, subject, submitted)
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

/** The people the repository's owners chose whose latest decisive review asks for changes after `after`, or whose standing changes request has follow-up comments after `after`. */
function requestingAuthors(
  reviews: readonly Activity[],
  fresh: readonly Activity[],
): ReadonlySet<string> {
  const standing = new Map<string, Activity>()
  for (const review of reviews) {
    if (review.state !== undefined && DECISIVE_STATES.has(review.state)) {
      standing.set(review.note.author, review)
    }
  }
  const activeReviewers = [...standing.values()].filter(
    ({ state, note }) => state === CHANGES_REQUESTED_STATE && note.author !== "",
  )
  const newReviews = new Set(fresh.map(({ note }) => note.id))
  const freshCommentAuthors = new Set(
    fresh.filter(({ note }) => note.body.trim() !== "").map(({ note }) => note.author),
  )
  return new Set(
    activeReviewers
      .filter(({ note }) => newReviews.has(note.id) || freshCommentAuthors.has(note.author))
      .map(({ note }) => note.author),
  )
}

function byTimeThenId(left: Activity, right: Activity): number {
  return (
    compareCodeUnits(left.note.at, right.note.at) || compareCodeUnits(left.note.id, right.note.id)
  )
}

/** The notes of `fresh` by a trusted author that say something, each body capped. */
function trustedNotes(
  fresh: readonly Activity[],
  trusted: ReadonlySet<string>,
): readonly ReviewNote[] {
  return fresh
    .filter(({ note }) => trusted.has(note.author) && note.body.trim() !== "")
    .map(({ note }) => ({ ...note, body: excerpt(note.body, MAX_NOTE_CHARACTERS) }))
}

/** The greatest of `times`, or `after` when none is newer. */
function nextCursor(times: readonly string[], after: string | undefined): string | undefined {
  return times.reduce<string | undefined>((cursor, time) => {
    if (isAfter(time, cursor)) {
      return time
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

const COMMENT_OVERLAP_MS = 1000

/** Request the boundary second even on a server with an exclusive update-time filter. */
function commentQuery({ after, boundary }: FeedbackRead): Record<string, string> {
  if (after === undefined) {
    return {}
  }
  if (boundary === undefined) {
    return { since: after }
  }
  return {
    since: new Date(Date.parse(after) - COMMENT_OVERLAP_MS).toISOString().replace(".000Z", "Z"),
  }
}

/**
 * The trusted feedback of pull request `number` after `past.after`, without the comments `past.own`
 * names, which the host posted itself. A person is trusted when GitHub says they may write to the
 * repository, asked once for each author of what is read after the cursor, never for a bot.
 * Conversation comments are listed with `since`, which filters by update time, so each is still
 * judged here by its creation time. Reviews and line comments are listed whole: a line comment counts
 * from its review's submission, which GitHub is not known to record as an update of the comment. The
 * cursor moves past everything judged, trusted or not, so untrusted activity is not read again on the
 * next look, and never past what a person not asked about wrote. A request for changes and the notes
 * of the people asked about are answered wherever the cursor stops, so what lies after it is read
 * again by the next read.
 * @throws {HttpRequestError} When a listing or a permission lookup fails, so no feedback is answered
 * on a read that could not establish who is trusted.
 * @throws {Error} When more people wrote than may be asked about and the read can neither say whether
 * changes are requested nor move its cursor.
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
  const listings = [
    { path: `/pulls/${number}/reviews`, query: {}, subject: subjects.reviews },
    { path: `/pulls/${number}/comments`, query: {}, subject: subjects.lineComments },
    { path: `/issues/${number}/comments`, query: commentQuery(past), subject: subjects.comments },
  ]
  const list = api.listCached ?? api.list
  const [reviews, lineComments, comments] = await mapBounded(
    listings,
    listings.length,
    async ({ path, query, subject }, _index, bound) =>
      wholeListing(await list(path, query, subject, bound), subject),
    { parent: signal },
  )
  const reviewRead = reviews
    .map((value) => reviewActivity(value, subjects.reviews))
    .filter((review) => review !== undefined)
    .sort(byTimeThenId)
  const submitted = new Map(reviewRead.map(({ note }) => [note.id, note.at]))
  const read = [
    ...reviewRead,
    ...lineComments.map((value) => reviewCommentActivity(value, subjects.lineComments, submitted)),
    ...comments.map((value) => commentActivity(value, subjects.comments)),
  ]
  const unread = unreadFeedback(after, past.boundary)
  const posted = new Set(past.own)
  const fresh = read
    .filter(({ note }) => unread(note.at, note.id) && !posted.has(note.id))
    .sort(byTimeThenId)
  const look = { forge: "GitHub", request: `pull request ${number}` } as const
  const requesting = requestingAuthors(reviewRead, fresh)
  const chosen = fresh
    .filter(({ note }) => note.author !== "")
    .map(({ note }) => ({ author: note.author, at: note.at }))
  const asked = askedAuthors(requesting, chosen)
  const times = read.map(({ note }) => note.at)
  const judged = judgedTimes({ times, fresh: chosen, asked, since: after }, look)
  const trusted = await trustedAuthors(api, asked, signal)
  const changesRequested = requestedByTrusted(requesting, trusted, look)
  const notes = trustedNotes(fresh, trusted)
  let cursorTimes = judged
  if (!changesRequested && notes.length === 0) {
    const settledBefore = Date.now() - CURSOR_SETTLE_MS
    cursorTimes = judged.filter((time) => Date.parse(time) <= settledBefore)
  }
  const cursor = nextCursor(cursorTimes, after)
  return feedbackBatch(
    { changesRequested, notes, cursor },
    past,
    read.map(({ note }) => note),
  )
}

export { commentNoteId, githubFeedback, MAX_NOTE_CHARACTERS }
