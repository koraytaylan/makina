/** The lookup cap of a GitHub feedback read: whom it asks about first, where its cursor stops and when it fails. */
import { expect, test } from "bun:test"
import { compareCodeUnits } from "../src/compare.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { MAX_AUTHOR_LOOKUPS } from "../src/feedbackLookupCap.ts"
import { clearGithubTrustedAuthorsCache } from "../src/forgeGithubTrust.ts"
import type { FakeGithub } from "./fakeGithub.ts"
import type { FakePerson } from "./fakeGithubPeople.ts"
import { ADMIN, askedAbout, feedbackOf, WRITER, withPull } from "./forgeGithubFixture.ts"
import { rejectionOf } from "./httpServer.ts"

const AT = "2026-01-01T00:00:00Z"

/** `count` members named `dev<index>`, each with `permission`. */
function developers(count: number, permission: "write" | "read"): FakePerson[] {
  return Array.from({ length: count }, (_unused, index) => ({ login: `dev${index}`, permission }))
}

/** A comment by each of `authors`, in order, whose text is its author's login; the comments' times. */
function commentBy(github: FakeGithub, number: number, authors: readonly FakePerson[]): string[] {
  for (const author of authors) {
    github.addComment(number, { author, body: author.login })
  }
  return github.comments(number).map((comment) => comment.createdAt)
}

test("a look asks about no more people than the lookup cap, oldest first, and stops its cursor before what the next person wrote, where the next look reads on", async () => {
  await withPull(async (github, number) => {
    const logins = developers(MAX_AUTHOR_LOOKUPS + 1, "write").map(({ login }) => login)
    const times = commentBy(github, number, developers(MAX_AUTHOR_LOOKUPS + 1, "write"))
    const first = await feedbackOf(github, number)
    expect(first.notes.map((note) => note.author)).toEqual(logins.slice(0, MAX_AUTHOR_LOOKUPS))
    expect(new Set(askedAbout(github))).toEqual(new Set(logins.slice(0, MAX_AUTHOR_LOOKUPS)))
    expect(first.cursor).toBe(times[MAX_AUTHOR_LOOKUPS - 1])
    // Bypass the cross-poll permission cache so this lookup-cap test verifies fresh second-pass ordering.
    clearGithubTrustedAuthorsCache()
    const second = await feedbackOf(github, number, first.cursor)
    expect(second.notes.map((note) => note.author)).toEqual(logins.slice(MAX_AUTHOR_LOOKUPS))
    expect(new Set(askedAbout(github).slice(MAX_AUTHOR_LOOKUPS))).toEqual(
      new Set(logins.slice(MAX_AUTHOR_LOOKUPS)),
    )
    expect(second.cursor).toBe(times.at(-1))
  })
})

test("a request for changes by a person who may write is reported at once, however many people wrote before it: those who ask for changes are asked about first", async () => {
  await withPull(async (github, number) => {
    const times = commentBy(github, number, developers(MAX_AUTHOR_LOOKUPS, "read"))
    github.submitReview(number, { author: ADMIN, state: "CHANGES_REQUESTED", body: "Split it." })
    const first = await feedbackOf(github, number)
    expect(first.changesRequested).toBe(true)
    expect(first.notes.map((note) => note.body)).toEqual(["Split it."])
    expect(askedAbout(github)).toHaveLength(MAX_AUTHOR_LOOKUPS)
    expect(askedAbout(github)).toContain("ana")
    // One commenter was not asked about, so the cursor stops before that comment and the next look
    // reads it, and with it the request that still stands after the cursor.
    expect(first.cursor).toBe(times[MAX_AUTHOR_LOOKUPS - 2])
    // Bypass the cross-poll permission cache so this lookup-cap test verifies fresh second-pass ordering.
    clearGithubTrustedAuthorsCache()
    const second = await feedbackOf(github, number, first.cursor)
    expect(second.changesRequested).toBe(true)
    expect(second.notes.map((note) => note.body)).toEqual(["Split it."])
    expect(askedAbout(github).slice(MAX_AUTHOR_LOOKUPS).toSorted(compareCodeUnits)).toEqual([
      "ana",
      `dev${MAX_AUTHOR_LOOKUPS - 1}`,
    ])
    expect(second.cursor).toBe(second.notes[0]?.at)
    const third = await feedbackOf(github, number, second.cursor)
    expect(third).toEqual({ changesRequested: false, notes: [], cursor: second.cursor })
  })
})

test("what a person asked about wrote after the stop is answered now and read again by the next look", async () => {
  await withPull(async (github, number) => {
    const asked = developers(MAX_AUTHOR_LOOKUPS, "write")
    const logins = asked.map(({ login }) => login)
    commentBy(github, number, asked)
    github.addComment(number, { author: WRITER, body: "Late." })
    github.addComment(number, { author: asked[0] ?? null, body: "Again." })
    const times = github.comments(number).map((comment) => comment.createdAt)
    const first = await feedbackOf(github, number)
    expect(first.notes.map((note) => note.body)).toEqual([...logins, "Again."])
    expect(new Set(askedAbout(github))).toEqual(new Set(logins))
    expect(first.cursor).toBe(times[MAX_AUTHOR_LOOKUPS - 1])
    // Bypass the cross-poll permission cache so this lookup-cap test verifies fresh second-pass ordering.
    clearGithubTrustedAuthorsCache()
    const second = await feedbackOf(github, number, first.cursor)
    expect(second.notes.map((note) => note.body)).toEqual(["Late.", "Again."])
    expect(new Set(askedAbout(github).slice(MAX_AUTHOR_LOOKUPS))).toEqual(new Set(["ben", "dev0"]))
    expect(second.cursor).toBe(times.at(-1))
  })
})

test("a request for changes its reviewer withdrew past the stop is not reported: a reviewer's standing is their latest decisive review, wherever the cursor stops", async () => {
  await withPull(async (github, number) => {
    github.submitReview(number, { author: ADMIN, state: "CHANGES_REQUESTED", body: "Split it." })
    const times = commentBy(github, number, developers(MAX_AUTHOR_LOOKUPS, "write"))
    github.submitReview(number, { author: ADMIN, state: "APPROVED" })
    const feedback = await feedbackOf(github, number)
    expect(feedback.changesRequested).toBe(false)
    expect(feedback.notes[0]?.body).toBe("Split it.")
    expect(feedback.cursor).toBe(times[MAX_AUTHOR_LOOKUPS - 2])
  })
})

/** What a look of pull request `number` fails with when it cannot move its cursor. */
function noProgress(number: number): string {
  return `GitHub cannot be asked about everyone who wrote on pull request ${number}: one look asks about at most ${MAX_AUTHOR_LOOKUPS} people, and the oldest feedback it has not read is by a person past that limit, so the feedback cannot be read`
}

test("a look whose oldest unread feedback is by a person it cannot ask about fails rather than answer without progress, and asks GitHub about nobody", async () => {
  await withPull(async (github, number) => {
    github.addComment(number, { author: WRITER, body: "First." })
    for (const author of developers(MAX_AUTHOR_LOOKUPS, "write")) {
      github.submitReview(number, { author, state: "CHANGES_REQUESTED", body: "No." })
    }
    const error = await rejectionOf(feedbackOf(github, number), "feedback")
    expect(errorMessage(error)).toBe(noProgress(number))
    expect(askedAbout(github)).toEqual([])
  })
  await withPull(async (github, number) => {
    for (const author of developers(MAX_AUTHOR_LOOKUPS + 1, "write")) {
      github.addComment(number, { author, body: "Same second.", at: AT })
    }
    const error = await rejectionOf(feedbackOf(github, number), "feedback")
    expect(errorMessage(error)).toBe(noProgress(number))
    expect(askedAbout(github)).toEqual([])
  })
})

test("more people asking for changes than the lookup cap fail the look when none of those asked about may write, and are a request when one may", async () => {
  await withPull(async (github, number) => {
    for (const author of developers(MAX_AUTHOR_LOOKUPS + 1, "read")) {
      github.submitReview(number, { author, state: "CHANGES_REQUESTED", body: "No." })
    }
    const error = await rejectionOf(feedbackOf(github, number), "feedback")
    expect(errorMessage(error)).toBe(
      `GitHub cannot be asked about everyone who asks for changes on pull request ${number}: one look asks about at most ${MAX_AUTHOR_LOOKUPS} people, and none of those asked about may write, so whether a reviewer asks for changes cannot be told`,
    )
    expect(askedAbout(github)).toHaveLength(MAX_AUTHOR_LOOKUPS)
  })
  await withPull(async (github, number) => {
    github.submitReview(number, { author: WRITER, state: "CHANGES_REQUESTED", body: "Split it." })
    for (const author of developers(MAX_AUTHOR_LOOKUPS, "read")) {
      github.submitReview(number, { author, state: "CHANGES_REQUESTED", body: "No." })
    }
    const feedback = await feedbackOf(github, number)
    expect(feedback.changesRequested).toBe(true)
    expect(feedback.notes.map((note) => note.body)).toEqual(["Split it."])
    // Selection is ordered, but concurrent permission requests can reach the server in any order.
    const expected = [WRITER, ...developers(MAX_AUTHOR_LOOKUPS - 1, "read")].map(
      ({ login }) => login,
    )
    expect(askedAbout(github).toSorted(compareCodeUnits)).toEqual(
      expected.toSorted(compareCodeUnits),
    )
  })
})
