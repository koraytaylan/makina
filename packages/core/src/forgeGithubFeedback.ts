/** The trusted review feedback of one GitHub pull request: its reviews, review comments and conversation comments. */
import { compareCodeUnits } from "./compare.ts"
import { excerpt } from "./excerpt.ts"
import {
  AUTHOR_ASSOCIATION_KEY,
  CREATED_AT_KEY,
  PULL_REQUEST_REVIEW_ID_KEY,
  SUBMITTED_AT_KEY,
} from "./externalKeys.ts"
import { askedAuthors, judgedTimes, requestedByTrusted } from "./feedbackLookupCap.ts"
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
import { NOT_FOUND_STATUS } from "./httpAttempt.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { mapSequentially } from "./sequential.ts"

/** Cap on one note's body, in UTF-16 code units. */
const MAX_NOTE_CHARACTERS = 4000
/** Cap on the notes one feedback read returns; the newest are kept and older ones dropped. */
const MAX_NOTES = 50

/**
 * The `author_association` values of people the repository's owners chose: its owner, a member of the
 * organization that owns it, and an invited collaborator. An association says how a person relates
 * to the repository, not what they may do there, so it only spares everyone else a permission lookup.
 */
const CHOSEN_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"])
/** The permissions that let a person push; GitHub answers `write` for its maintain role and `read` for triage. */
const WRITE_PERMISSIONS: ReadonlySet<string> = new Set(["admin", "write"])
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
  /** Its `author` is empty unless a person the repository's owners chose wrote it. */
  readonly note: ReviewNote
  /** A review's state; undefined for a comment. */
  readonly state?: string
}

/** The author's login when a person the repository's owners chose wrote the entry, not a bot; else undefined. */
function chosenAuthor(record: Record<string, unknown>, subject: string): string | undefined {
  const association = replyString(record, AUTHOR_ASSOCIATION_KEY, subject, "an author association")
  if (record.user === null) {
    return undefined
  }
  const user = replyRecord(record.user, subject, "an author")
  const login = replyString(user, "login", subject, "an author login")
  const type = replyString(user, "type", subject, "an author type")
  if (!CHOSEN_ASSOCIATIONS.has(association) || type === BOT_TYPE) {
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

/**
 * Whether GitHub says `login` may write to the repository; an account it does not know may not.
 * @throws {HttpRequestError} When the lookup fails any other way or answers without a permission.
 */
async function mayWrite(
  api: GithubApi,
  login: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const subject = `the repository permission of ${login}`
  let reply: unknown
  try {
    const path = `/collaborators/${encodeURIComponent(login)}/permission`
    reply = await api.send("GET", path, undefined, signal)
  } catch (error) {
    if (error instanceof HttpRequestError && error.status === NOT_FOUND_STATUS) {
      return false
    }
    throw error
  }
  const record = replyRecord(reply, subject, "a permission")
  return WRITE_PERMISSIONS.has(replyString(record, "permission", subject, "a permission"))
}

/** The people the repository's owners chose whose latest decisive review asks for changes after the cursor. */
function requestingAuthors(
  reviews: readonly Activity[],
  after: string | undefined,
): ReadonlySet<string> {
  const standing = new Map<string, Activity>()
  for (const review of reviews) {
    if (review.state !== undefined && DECISIVE_STATES.has(review.state)) {
      standing.set(review.note.author, review)
    }
  }
  const requests = [...standing.values()].filter(
    ({ state, note }) =>
      state === CHANGES_REQUESTED_STATE && isAfter(note.at, after) && note.author !== "",
  )
  return new Set(requests.map(({ note }) => note.author))
}

/** Those of `asked` whom GitHub says may write to the repository, each asked about once. */
async function trustedAuthors(
  api: GithubApi,
  asked: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<ReadonlySet<string>> {
  const authors = [...asked]
  const verdicts = await mapSequentially(authors, (login) => mayWrite(api, login, signal))
  return new Set(authors.filter((_, index) => verdicts[index]))
}

function byTimeThenId(left: Activity, right: Activity): number {
  return (
    compareCodeUnits(left.note.at, right.note.at) || compareCodeUnits(left.note.id, right.note.id)
  )
}

/** The notes of `fresh` by a trusted author that say something, the newest MAX_NOTES of them, each body capped. */
function trustedNotes(
  fresh: readonly Activity[],
  trusted: ReadonlySet<string>,
): readonly ReviewNote[] {
  return fresh
    .filter(({ note }) => trusted.has(note.author) && note.body.trim() !== "")
    .map(({ note }) => ({ ...note, body: excerpt(note.body, MAX_NOTE_CHARACTERS) }))
    .slice(-MAX_NOTES)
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
  let since: Record<string, string> = {}
  if (after !== undefined) {
    since = { since: after }
  }
  const [reviews, lineComments, comments] = await Promise.all([
    api.list(`/pulls/${number}/reviews`, {}, subjects.reviews, signal),
    api.list(`/pulls/${number}/comments`, {}, subjects.lineComments, signal),
    api.list(`/issues/${number}/comments`, since, subjects.comments, signal),
  ])
  const reviewRead = wholeListing(reviews, subjects.reviews)
    .map((value) => reviewActivity(value, subjects.reviews))
    .filter((review) => review !== undefined)
  const submitted = new Map(reviewRead.map(({ note }) => [note.id, note.at]))
  const read = [
    ...reviewRead,
    ...wholeListing(lineComments, subjects.lineComments).map((value) =>
      reviewCommentActivity(value, subjects.lineComments, submitted),
    ),
    ...wholeListing(comments, subjects.comments).map((value) =>
      commentActivity(value, subjects.comments),
    ),
  ]
  const posted = new Set(past.own)
  const fresh = read
    .filter(({ note }) => isAfter(note.at, after) && !posted.has(note.id))
    .sort(byTimeThenId)
  const look = { forge: "GitHub", request: `pull request ${number}` } as const
  const requesting = requestingAuthors(reviewRead, after)
  const chosen = fresh
    .filter(({ note }) => note.author !== "")
    .map(({ note }) => ({ author: note.author, at: note.at }))
  const asked = askedAuthors(requesting, chosen)
  const times = read.map(({ note }) => note.at)
  const judged = judgedTimes({ times, fresh: chosen, asked, since: after }, look)
  const trusted = await trustedAuthors(api, asked, signal)
  return {
    changesRequested: requestedByTrusted(requesting, trusted, look),
    notes: trustedNotes(fresh, trusted),
    cursor: nextCursor(judged, after),
  }
}

export { commentNoteId, githubFeedback, MAX_NOTE_CHARACTERS, MAX_NOTES }
