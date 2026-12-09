/**
 * The cap on the people one read of a request's feedback asks its forge about, and what a read does
 * when more people wrote: whom it asks about first, how far its cursor may move and when it fails.
 */
import type { Forge } from "./forge.ts"

/** Cap on the distinct people one feedback read asks its forge about; its cursor stops before what anyone else wrote. */
const MAX_AUTHOR_LOOKUPS = 20

/** One piece of feedback by a person the forge must be asked about. */
interface Authored<A> {
  readonly author: A
  /** When it counts from: ISO 8601 UTC text, which orders as text. */
  readonly at: string
}

/** The request a capped read is of, as its failures name it: `GitHub` and `pull request 7`. */
interface CappedRead {
  readonly forge: Forge["name"]
  readonly request: string
}

/** What a read's cursor is judged from. */
interface Judged<A> {
  /** The time of everything read. */
  readonly times: readonly string[]
  /** The feedback after the cursor by people the forge must be asked about, oldest first. */
  readonly fresh: readonly Authored<A>[]
  readonly asked: ReadonlySet<A>
  /** The cursor the read started from. */
  readonly since: string | undefined
}

/**
 * The people one read asks its forge about, at most MAX_AUTHOR_LOOKUPS: first `requesting`, whose
 * answer decides whether changes are requested, then the authors of `fresh` in its order.
 */
function askedAuthors<A>(
  requesting: ReadonlySet<A>,
  fresh: readonly Authored<A>[],
): ReadonlySet<A> {
  const authors = [...new Set([...requesting, ...fresh.map(({ author }) => author)])]
  return new Set(authors.slice(0, MAX_AUTHOR_LOOKUPS))
}

/**
 * The times a read's cursor may move past: all of them when every author of `fresh` was asked about,
 * else those before the first piece by a person who was not, so the next read starts there and asks
 * about that person.
 * @throws {Error} When none of those is after `since`, since a read from the same cursor would judge
 * nothing more.
 */
function judgedTimes<A>(
  { times, fresh, asked, since }: Judged<A>,
  { forge, request }: CappedRead,
): readonly string[] {
  const unasked = fresh.find(({ author }) => !asked.has(author))
  if (unasked === undefined) {
    return times
  }
  const judged = times.filter((time) => time < unasked.at)
  if (!judged.some((time) => since === undefined || time > since)) {
    throw new Error(
      `${forge} cannot be asked about everyone who wrote on ${request}: one look asks about at most ${MAX_AUTHOR_LOOKUPS} people, and the oldest feedback it has not read is by a person past that limit, so the feedback cannot be read`,
    )
  }
  return judged
}

/**
 * Whether one of `requesting` is among `trusted`.
 * @throws {Error} When none is and more people ask for changes than were asked about, since the
 * answer that nobody asks for changes would pass over the requests of the rest.
 */
function requestedByTrusted<A>(
  requesting: ReadonlySet<A>,
  trusted: ReadonlySet<A>,
  { forge, request }: CappedRead,
): boolean {
  const requested = [...requesting].some((author) => trusted.has(author))
  if (!requested && requesting.size > MAX_AUTHOR_LOOKUPS) {
    throw new Error(
      `${forge} cannot be asked about everyone who asks for changes on ${request}: one look asks about at most ${MAX_AUTHOR_LOOKUPS} people, and none of those asked about may write, so whether a reviewer asks for changes cannot be told`,
    )
  }
  return requested
}

export { askedAuthors, judgedTimes, MAX_AUTHOR_LOOKUPS, requestedByTrusted }
