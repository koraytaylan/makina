/** The trusted review feedback of a GitLab merge request: its discussions read after a cursor, by project members. */
import { compareCodeUnits } from "./compare.ts"
import { asRefusal } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { ACCESS_LEVEL_KEY, MEMBERSHIP_STATE_KEY } from "./externalKeys.ts"
import { feedbackBatch, unreadFeedback } from "./feedbackBatch.ts"
import { askedAuthors, judgedTimes, requestedByTrusted } from "./feedbackLookupCap.ts"
import type { FeedbackRead, ReviewFeedback, ReviewNote } from "./forge.ts"
import { type GitlabCall, gitlabGet, gitlabList, replyFailure, requestIid } from "./gitlabApi.ts"
import { type GitlabNote, noteName, parseDiscussions, utcTimestamp } from "./gitlabNotes.ts"
import { boundedTtlCache } from "./hostRegistry.ts"
import { NOT_FOUND_STATUS } from "./httpAttempt.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"
import { mapBounded } from "./sequential.ts"

/** Cap on one note's text in the feedback. */
const MAX_NOTE_CHARACTERS = 4000
/** GitLab's Developer access level, the lowest that may push to the project. */
const DEVELOPER_ACCESS_LEVEL = 30
/** The state of a member whose membership is in force. */
const ACTIVE_STATE = "active"
/** Duration GitLab project member trust verdicts stay cached across polls (5 minutes). */
const TRUSTED_CACHE_TTL_MS = 300_000
/** Maximum number of GitLab member trust entries kept in memory. */
const MAX_TRUSTED_CACHE_ENTRIES = 512

/** A note after the cursor and whether its discussion waits on a resolution. */
interface FreshNote {
  readonly note: GitlabNote
  readonly unresolved: boolean
}

/** Whether the lookup reply of the member `userId` grants at least Developer in a membership in force. */
function grantsDeveloper(reply: unknown, userId: number): boolean {
  const subject = `the project member ${userId}`
  if (!isPlainRecord(reply)) {
    throw replyFailure(subject, "with something other than a member")
  }
  const level = reply[ACCESS_LEVEL_KEY]
  if (!isNonNegativeSafeInteger(level)) {
    throw replyFailure(subject, "without an access level")
  }
  if (typeof reply.state !== "string") {
    throw replyFailure(subject, "without a state")
  }
  const membership = reply[MEMBERSHIP_STATE_KEY]
  if (membership !== undefined && typeof membership !== "string") {
    throw replyFailure(subject, "with a membership state that is not text")
  }
  const active = reply.state === ACTIVE_STATE && (membership ?? ACTIVE_STATE) === ACTIVE_STATE
  return active && level >= DEVELOPER_ACCESS_LEVEL
}

function trustedMembersCache() {
  return boundedTtlCache<boolean>(
    "gitlabTrustedMembers",
    MAX_TRUSTED_CACHE_ENTRIES,
    TRUSTED_CACHE_TTL_MS,
  )
}

/** Clear cached GitLab project membership verdicts (intended for tests). */
function clearGitlabTrustedMembersCache(): void {
  trustedMembersCache().clear()
}

/** Whether `userId` is a Developer or higher of the project, inherited memberships included; no member is untrusted. */
async function memberTrusted(call: GitlabCall, userId: number): Promise<boolean> {
  const cacheKey = `${call.connection.apiUrl}\0${call.connection.project}\0${userId}`
  const cached = trustedMembersCache().get(cacheKey)
  if (cached !== undefined) {
    return cached
  }
  let reply: unknown
  try {
    reply = await gitlabGet(call, `/members/all/${userId}`)
  } catch (error) {
    if (error instanceof HttpRequestError && error.status === NOT_FOUND_STATUS) {
      trustedMembersCache().set(cacheKey, false)
      return false
    }
    throw error
  }
  const trusted = grantsDeveloper(reply, userId)
  trustedMembersCache().set(cacheKey, trusted)
  return trusted
}

/** Concurrent membership checks when judging feedback authors. */
const TRUST_CONCURRENCY = 4

/** The trusted among `asked`, each looked up once with bounded concurrency. */
async function trustedAuthors(
  call: GitlabCall,
  asked: ReadonlySet<number>,
): Promise<ReadonlySet<number>> {
  const authors = [...asked]
  const bounds: { parent?: AbortSignal } = {}
  if (call.signal !== undefined) {
    bounds.parent = call.signal
  }
  const verdicts = await mapBounded(
    authors,
    TRUST_CONCURRENCY,
    (userId, _index, bound) => memberTrusted({ ...call, signal: bound }, userId),
    bounds,
  )
  return new Set(authors.filter((_, index) => verdicts[index]))
}

function byTime(left: FreshNote, right: FreshNote): number {
  return (
    compareCodeUnits(left.note.at, right.note.at) ||
    compareCodeUnits(noteName(left.note.id), noteName(right.note.id))
  )
}

function reviewNote(note: GitlabNote): ReviewNote {
  const quoted: ReviewNote = {
    id: noteName(note.id),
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

/** `after` in UTC, or a refusal when the cursor given is no ISO 8601 time. */
function cursorTime(after: string | undefined): string | undefined {
  if (after === undefined) {
    return undefined
  }
  const time = utcTimestamp(after)
  if (time === undefined) {
    throw new Error(asRefusal("the GitLab feedback cursor is not an ISO 8601 time"))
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

/**
 * The trusted feedback of the merge request `number` after `after`. A person is trusted as an active
 * project member, inherited memberships included, with at least Developer; system notes and the notes
 * `own` names, which the host posted itself, are never feedback. Changes are requested by a trusted
 * note after the cursor in an unresolved discussion. At most one packet of notes are answered,
 * oldest first. The cursor covers every note by a person judged, trusted or
 * not, and never one by a person not looked up; a request for changes and the notes of the people
 * looked up are answered wherever it stops, so what lies after it is read again by the next read.
 * @throws {Error} When more people wrote than may be looked up and the read can neither say whether
 * changes are requested nor move its cursor.
 */
async function gitlabFeedback(
  call: GitlabCall,
  number: number,
  past: FeedbackRead,
): Promise<ReviewFeedback> {
  const { after, own } = past
  const posted = new Set(own)
  const iid = requestIid(number)
  const since = cursorTime(after)
  const unread = unreadFeedback(since, past.boundary)
  const subject = `the discussions of the merge request ${iid}`
  const path = `/merge_requests/${iid}/discussions`
  const discussions = parseDiscussions(await gitlabList(call, path, {}, subject), subject)
  const read = discussions.flatMap((discussion) => discussion.notes)
  const fresh = discussions
    .flatMap(({ notes, unresolved }) => notes.map((note) => ({ note, unresolved })))
    .filter(({ note }) => unread(note.at, noteName(note.id)))
    .filter(({ note }) => !posted.has(noteName(note.id)))
    .sort(byTime)
  const look = { forge: "GitLab", request: `merge request ${iid}` } as const
  const written = fresh.map(({ note }) => ({ author: note.authorId, at: note.at }))
  const waiting = fresh.filter(({ unresolved }) => unresolved)
  const requesting = new Set(waiting.map(({ note }) => note.authorId))
  const asked = askedAuthors(requesting, written)
  const times = read.map((note) => note.at)
  const judged = judgedTimes({ times, fresh: written, asked, since }, look)
  const trusted = await trustedAuthors(call, asked)
  const kept = fresh.filter(({ note }) => trusted.has(note.authorId))
  return feedbackBatch(
    {
      changesRequested: requestedByTrusted(requesting, trusted, look),
      notes: kept.map(({ note }) => reviewNote(note)),
      cursor: nextCursor(judged, after),
    },
    past,
    read.map((note) => ({ at: note.at, id: noteName(note.id) })),
  )
}

export { clearGitlabTrustedMembersCache, gitlabFeedback, MAX_NOTE_CHARACTERS }
