import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import { githubForge } from "../src/forgeGithub.ts"
import { MAX_NOTE_CHARACTERS, MAX_NOTES } from "../src/forgeGithubFeedback.ts"
import { MAX_SERVICE_PAGES } from "../src/httpClient.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import type { FakePerson } from "./fakeGithubState.ts"
import { FAST_LIMITS, rejectionOf } from "./httpServer.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
const BRANCH = "makina/plan-7"
const HEAD = "1111111111111111111111111111111111111111"
/** A page small enough that a handful of reviews and comments spans pages. */
const SMALL_PAGE = 2
/** Fast limits with room for fifty notes in one reply. */
const LIMITS = { ...FAST_LIMITS, maxBytes: 1_048_576 }
/** The listings that take `since`: review comments and conversation comments, not reviews. */
const SINCE_LISTINGS = 2

const OWNER: FakePerson = { login: "ana", association: "OWNER" }
const MEMBER: FakePerson = { login: "ben", association: "MEMBER" }
const COLLABORATOR: FakePerson = { login: "cleo", association: "COLLABORATOR" }
const CONTRIBUTOR: FakePerson = { login: "dan", association: "CONTRIBUTOR" }
const BOT: FakePerson = { login: "ci[bot]", association: "OWNER", bot: true }

/** Run `body` with a fake GitHub holding one open pull request, and its number. */
function withPull<T>(
  body: (github: FakeGithub, number: number) => Promise<T>,
  pageSize?: number,
): Promise<T> {
  let options: Parameters<typeof withFakeGithub>[0] = { repository: REPOSITORY, token: TOKEN }
  if (pageSize !== undefined) {
    options = { ...options, pageSize }
  }
  return withFakeGithub(options, (github) => {
    github.pushBranch(BRANCH, HEAD)
    return body(github, github.openPullRequest({ branch: BRANCH }))
  })
}

/** The feedback after `after`, read by a host that posted the notes `own` names. */
function feedbackOf(
  github: FakeGithub,
  number: number,
  after: string | undefined,
  own: readonly string[] = [],
) {
  return githubForge(github.connection, LIMITS).feedback(number, { after, own })
}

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
  // The token's account is a member, so nothing but the id tells its comment from a reviewer's.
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

test("only what was recorded after the cursor counts, and listings ask for it with since", async () => {
  await withPull(async (github, number) => {
    github.submitReview(number, { author: OWNER, state: "CHANGES_REQUESTED", body: "Old." })
    github.addComment(number, { author: OWNER, body: "Old too." })
    const first = await feedbackOf(github, number, undefined)
    github.addComment(number, { author: MEMBER, body: "New." })
    const sent = github.requests.length
    const second = await feedbackOf(github, number, first.cursor)
    expect(second.changesRequested).toBe(false)
    expect(second.notes.map((note) => note.body)).toEqual(["New."])
    const since = github.requests.slice(sent).map((request) => request.query.since)
    expect(since.filter((value) => value === first.cursor)).toHaveLength(SINCE_LISTINGS)
    expect(second.cursor).toBe(second.notes[0]?.at)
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

test("a note's body is cut to its cap and only the newest notes are kept", async () => {
  await withPull(async (github, number) => {
    const long = "x".repeat(MAX_NOTE_CHARACTERS + 1)
    github.addComment(number, { author: OWNER, body: long })
    const bodies = Array.from({ length: MAX_NOTES }, (_unused, index) => `note ${index}`)
    for (const body of bodies) {
      github.addComment(number, { author: OWNER, body })
    }
    const { notes } = await feedbackOf(github, number, undefined)
    expect(notes.map((note) => note.body)).toEqual(bodies)
    github.addComment(number, { author: OWNER, body: long, at: "2027-01-01T00:00:00Z" })
    const newest = (await feedbackOf(github, number, undefined)).notes.at(-1)
    expect(newest?.body.length).toBeLessThanOrEqual(MAX_NOTE_CHARACTERS)
    expect(newest?.body).toContain("characters omitted")
  })
})

test("a review listing past the client's page cap fails closed rather than hide the newest reviews", async () => {
  await withPull(async (github, number) => {
    for (const _page of Array.from({ length: MAX_SERVICE_PAGES + 1 })) {
      github.submitReview(number, { author: OWNER, state: "COMMENTED", body: "More." })
    }
    const error = await rejectionOf(feedbackOf(github, number, undefined), "feedback")
    expect(errorMessage(error)).toBe(
      `GitHub listed more than ${MAX_SERVICE_PAGES} pages of the reviews of pull request ${number}, so they cannot all be read`,
    )
  }, 1)
})
