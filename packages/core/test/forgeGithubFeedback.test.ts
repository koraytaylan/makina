import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import { MAX_FEEDBACK_NOTES } from "../src/feedbackBatch.ts"
import { githubForge } from "../src/forgeGithub.ts"
import { MAX_NOTE_CHARACTERS } from "../src/forgeGithubFeedback.ts"
import { MAX_SERVICE_PAGES } from "../src/httpClient.ts"
import type { FakeGithub } from "./fakeGithub.ts"
import type { FakePerson } from "./fakeGithubPeople.ts"
import { feedbackOf, LIMITS, REPOSITORY, withPull } from "./forgeGithubFixture.ts"
import { rejectionOf } from "./httpServer.ts"

/** A page small enough that a handful of reviews and comments spans pages. */
const SMALL_PAGE = 2

const OWNER: FakePerson = { login: "ana", association: "OWNER", permission: "admin" }
const MEMBER: FakePerson = { login: "ben", association: "MEMBER", permission: "write" }
const COLLABORATOR: FakePerson = { login: "cleo", association: "COLLABORATOR", permission: "write" }
const CONTRIBUTOR: FakePerson = { login: "dan", association: "CONTRIBUTOR" }
const BOT: FakePerson = { login: "ci[bot]", association: "OWNER", bot: true, permission: "admin" }

test("feedback carries trusted reviews, line comments and conversation comments, oldest first", async () => {
  await withPull(async (github, number) => {
    github.submitReview(number, { author: OWNER, state: "CHANGES_REQUESTED", body: "Split it." })
    github.addReviewComment(number, { author: MEMBER, body: "Rename.", path: "src/a.ts", line: 4 })
    github.addReviewComment(number, { author: MEMBER, body: "Old.", path: "src/b.ts", line: null })
    github.addComment(number, { author: COLLABORATOR, body: "And the docs." })
    const feedback = await feedbackOf(github, number, undefined)
    expect(feedback.changesRequested).toBe(true)
    expect(
      feedback.notes.map(({ author, body, file, line }) => ({ author, body, file, line })),
    ).toEqual([
      { author: "ana", body: "Split it.", file: undefined, line: undefined },
      { author: "ben", body: "Rename.", file: "src/a.ts", line: 4 },
      { author: "ben", body: "Old.", file: "src/b.ts", line: undefined },
      { author: "cleo", body: "And the docs.", file: undefined, line: undefined },
    ])
    expect(Object.hasOwn(feedback.notes[2] ?? {}, "line")).toBe(false)
    expect(feedback.cursor).toBe(feedback.notes[3]?.at)
  })
})

test("contributors, bots and deleted accounts are never notes", async () => {
  await withPull(async (github, number) => {
    github.submitReview(number, { author: CONTRIBUTOR, state: "CHANGES_REQUESTED", body: "No." })
    github.submitReview(number, { author: BOT, state: "CHANGES_REQUESTED", body: "Lint failed." })
    github.addComment(number, { author: null, body: "Ghost." })
    github.submitReview(number, { author: OWNER, state: "COMMENTED", body: "" })
    const feedback = await feedbackOf(github, number, undefined)
    expect(feedback).toEqual({ changesRequested: false, notes: [], cursor: feedback.cursor })
    expect(feedback.cursor).toBeString()
  })
})

test("a comment the host posted is left out by the id its post answered, never by its text", async () => {
  // The token's account may write, so nothing but the id tells its comment from a reviewer's.
  await withPull(async (github, number) => {
    const posted = await githubForge(github.connection, LIMITS).comment(number, "Pushed.")
    github.addComment(number, { author: MEMBER, body: "Pushed." })
    const bodies = async (own: readonly string[]) =>
      (await feedbackOf(github, number, undefined, own)).notes.map((note) => note.author)
    expect(await bodies([])).toEqual(["makina-bot", "ben"])
    expect(await bodies([posted])).toEqual(["ben"])
    expect(await bodies(["comment:0", "review:1"])).toEqual(["makina-bot", "ben"])
    // The cursor still moves past the host's own comment, so it is read once.
    const after = await feedbackOf(github, number, undefined, [posted])
    expect(after.cursor).toBe(github.comments(number).at(-1)?.createdAt)
  })
})

test("a request for changes the same reviewer later approved asks for nothing; a comments-only review keeps it", async () => {
  await withPull(async (github, number) => {
    github.submitReview(number, { author: OWNER, state: "CHANGES_REQUESTED" })
    github.submitReview(number, { author: OWNER, state: "APPROVED" })
    expect((await feedbackOf(github, number, undefined)).changesRequested).toBe(false)
    github.submitReview(number, { author: MEMBER, state: "CHANGES_REQUESTED" })
    github.submitReview(number, { author: MEMBER, state: "COMMENTED", body: "Any news?" })
    github.submitReview(number, { author: COLLABORATOR, state: "PENDING", body: "Draft." })
    const feedback = await feedbackOf(github, number, undefined)
    expect(feedback.changesRequested).toBe(true)
    expect(feedback.notes.map((note) => note.body)).toEqual(["Any news?"])
  })
})

test("a dismissed request for changes asks for nothing", async () => {
  await withPull(async (github, number) => {
    github.submitReview(number, { author: OWNER, state: "DISMISSED", body: "" })
    expect((await feedbackOf(github, number, undefined)).changesRequested).toBe(false)
  })
})

test("only what was recorded after the cursor counts, and only the conversation comments are listed with since", async () => {
  await withPull(async (github, number) => {
    github.submitReview(number, { author: OWNER, state: "CHANGES_REQUESTED", body: "Old." })
    github.addComment(number, { author: OWNER, body: "Old too." })
    const first = await feedbackOf(github, number, undefined)
    github.addComment(number, { author: MEMBER, body: "New." })
    const sent = github.requests.length
    const second = await feedbackOf(github, number, first.cursor)
    expect(second.changesRequested).toBe(false)
    expect(second.notes.map((note) => note.body)).toEqual(["New."])
    const since = github.requests
      .slice(sent)
      .filter((request) => request.query.since !== undefined)
      .map((request) => `${request.path} ${request.query.since}`)
    expect(since).toEqual([`/repos/${REPOSITORY}/issues/${number}/comments ${first.cursor}`])
    expect(second.cursor).toBe(second.notes[0]?.at)
  })
})

const [DRAFTED, ASKED, SUBMITTED] = [
  "2026-02-01T08:50:00Z",
  "2026-02-01T09:00:00Z",
  "2026-02-01T09:30:00Z",
]

test.each([
  ["kept at its draft time", {}],
  ["raised to the submission", { updatedAt: SUBMITTED }],
])(
  "a line comment drafted before the cursor, in a review submitted after it, is a note from the submission time, with its update time %s",
  async (_name, updated) => {
    await withPull(async (github, number) => {
      github.submitReview(number, {
        author: OWNER,
        state: "CHANGES_REQUESTED",
        body: "A.",
        at: ASKED,
      })
      const first = await feedbackOf(github, number, undefined)
      expect(first.cursor).toBe(ASKED)
      const review = github.submitReview(number, {
        author: MEMBER,
        state: "CHANGES_REQUESTED",
        at: SUBMITTED,
      })
      const line = { author: MEMBER, path: "src/a.ts", line: 4, at: DRAFTED }
      github.addReviewComment(number, { ...line, ...updated, body: "Rename.", review })
      const second = await feedbackOf(github, number, first.cursor)
      expect(second.changesRequested).toBe(true)
      expect(second.notes.map(({ author, body, at }) => ({ author, body, at }))).toEqual([
        { author: "ben", body: "Rename.", at: SUBMITTED },
      ])
      expect(second.cursor).toBe(SUBMITTED)
    })
  },
)

test("a line comment without a submitted review counts from its own time", async () => {
  await withPull(async (github, number) => {
    const pending = github.submitReview(number, { author: COLLABORATOR, state: "PENDING" })
    const line = { author: MEMBER, path: "src/a.ts", line: 4, at: DRAFTED }
    github.addReviewComment(number, { ...line, body: "Draft.", review: pending })
    github.addReviewComment(number, { ...line, body: "Alone.", at: ASKED })
    const whole = await feedbackOf(github, number, undefined)
    expect(whole.notes.map(({ body, at }) => ({ body, at }))).toEqual([
      { body: "Draft.", at: DRAFTED },
      { body: "Alone.", at: ASKED },
    ])
  })
})

test("the cursor moves past untrusted activity, and stays put when nothing newer was read", async () => {
  await withPull(async (github, number) => {
    const start = (await feedbackOf(github, number, undefined)).cursor
    expect(start).toBeUndefined()
    github.addComment(number, { author: CONTRIBUTOR, body: "+1" })
    const moved = await feedbackOf(github, number, undefined)
    expect(moved.notes).toEqual([])
    expect(moved.cursor).toBe(github.comments(number)[0]?.createdAt)
    const again = await feedbackOf(github, number, moved.cursor)
    expect(again).toEqual({ changesRequested: false, notes: [], cursor: moved.cursor })
  })
})

test("notes are ordered by time, then id, and read across pages", async () => {
  const at = "2026-02-01T00:00:00Z"
  await withPull(async (github, number) => {
    github.addComment(number, { author: OWNER, body: "c", at })
    github.addReviewComment(number, { author: OWNER, body: "b", path: "a.ts", line: 1, at })
    github.submitReview(number, { author: OWNER, state: "COMMENTED", body: "a", at })
    github.addComment(number, { author: OWNER, body: "first", at: "2026-01-15T00:00:00Z" })
    github.addComment(number, { author: OWNER, body: "last", at: "2026-03-01T00:00:00Z" })
    const feedback = await feedbackOf(github, number, undefined)
    expect(feedback.notes.map((note) => note.body)).toEqual(["first", "c", "b", "a", "last"])
    expect(feedback.notes.map((note) => note.id.split(":")[0])).toEqual([
      "comment",
      "comment",
      "review-comment",
      "review",
      "comment",
    ])
    expect(github.requests.some((request) => request.query.page === "2")).toBe(true)
  }, SMALL_PAGE)
})

test("the next batch includes every note beyond the count limit", async () => {
  await withPull(async (github, number) => {
    const long = "x".repeat(MAX_NOTE_CHARACTERS + 1)
    github.addComment(number, { author: OWNER, body: long })
    const bodies = Array.from({ length: MAX_FEEDBACK_NOTES }, (_unused, index) => `note ${index}`)
    for (const body of bodies) {
      github.addComment(number, { author: OWNER, body })
    }
    const first = await feedbackOf(github, number)
    expect(first.notes).toHaveLength(MAX_FEEDBACK_NOTES)
    expect(first.notes[0]?.body).toContain("characters omitted")
    expect(first.cursor).toBeUndefined()
    const next = await githubForge(github.connection, LIMITS).feedback(number, {
      after: first.cursor,
      own: [],
      answered: first.answered,
    })
    expect([...first.notes.slice(1), ...next.notes].map((note) => note.body)).toEqual(bodies)
    expect(next.answered).toBeUndefined()
    github.addComment(number, { author: OWNER, body: long, at: "2027-01-01T00:00:00Z" })
    const newest = (await feedbackOf(github, number, next.cursor)).notes.at(-1)
    expect(newest?.body.length).toBeLessThanOrEqual(MAX_NOTE_CHARACTERS)
    expect(newest?.body).toContain("characters omitted")
  })
})

test.each([
  [
    "reviews",
    (github: FakeGithub, number: number) =>
      github.submitReview(number, { author: OWNER, state: "COMMENTED", body: "More." }),
  ],
  [
    "review comments",
    (github: FakeGithub, number: number) =>
      github.addReviewComment(number, { author: OWNER, body: "More.", path: "a.ts", line: 1 }),
  ],
])(
  "a listing of %s past the client's page cap fails closed rather than hide the newest",
  async (listing, add) => {
    await withPull(async (github, number) => {
      for (const _page of Array.from({ length: MAX_SERVICE_PAGES + 1 })) {
        add(github, number)
      }
      const error = await rejectionOf(feedbackOf(github, number, ASKED), "feedback")
      expect(errorMessage(error)).toBe(
        `GitHub listed more than ${MAX_SERVICE_PAGES} pages of the ${listing} of pull request ${number}, so they cannot all be read`,
      )
    }, 1)
  },
)

test("out-of-order reviews are sorted chronologically and a follow-up comment from a standing reviewer requests changes", async () => {
  await withPull(async (github, number) => {
    // Submitted newer approval AFTER older changes-requested, added out of chronological order
    github.submitReview(number, {
      author: OWNER,
      state: "APPROVED",
      body: "Actually looks good.",
      at: "2026-02-02T00:00:00Z",
    })
    github.submitReview(number, {
      author: OWNER,
      state: "CHANGES_REQUESTED",
      body: "Fix this.",
      at: "2026-02-01T00:00:00Z",
    })
    // MEMBER requested changes before cursor, then follows up with a conversation comment after cursor
    github.submitReview(number, {
      author: MEMBER,
      state: "CHANGES_REQUESTED",
      body: "Needs tests.",
      at: "2026-02-01T00:00:00Z",
    })
    github.addComment(number, {
      author: MEMBER,
      body: "Still missing unit test for edge case.",
      at: "2026-02-03T00:00:00Z",
    })
    const afterCursor = "2026-02-02T12:00:00Z"
    const feedback = await feedbackOf(github, number, afterCursor)
    expect(feedback.changesRequested).toBe(true)
    expect(feedback.notes.map((n) => [n.author, n.body])).toEqual([
      ["ben", "Still missing unit test for edge case."],
    ])
  })
})

const SETTLED_PAST_CURSOR = "2026-02-02T00:00:00Z"
const MILLIS_SUFFIX = /\.\d+Z$/u

test("an open no-change poll holds the cursor behind the 2-second settle window so same-second comments are not lost", async () => {
  await withPull(async (github, number) => {
    const recentSecond = new Date().toISOString().replace(MILLIS_SUFFIX, "Z")
    github.addComment(number, { author: CONTRIBUTOR, body: "Recent noise", at: recentSecond })
    const feedback = await feedbackOf(github, number, SETTLED_PAST_CURSOR)
    expect(feedback.changesRequested).toBe(false)
    expect(feedback.notes).toEqual([])
    expect(feedback.cursor).toBe(SETTLED_PAST_CURSOR)
  })
})
