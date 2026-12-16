import { expect, test } from "bun:test"
import { compareCodeUnits } from "../src/compare.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { AUTHOR_ASSOCIATION_KEY, SUBMITTED_AT_KEY } from "../src/externalKeys.ts"
import { githubForge } from "../src/forgeGithub.ts"
import type { FakePerson } from "./fakeGithubPeople.ts"
import {
  ADMIN,
  askedAbout,
  feedbackOf,
  REPOSITORY,
  TOKEN,
  WRITER,
  withPull,
} from "./forgeGithubFixture.ts"
import {
  FAST_LIMITS,
  FORBIDDEN,
  jsonReply,
  type LoopbackService,
  NOT_FOUND,
  rejectionOf,
  withService,
} from "./httpServer.ts"

const NUMBER = 7
const AT = "2026-01-01T00:00:00Z"

const READING_MEMBER: FakePerson = { login: "cleo", association: "MEMBER", permission: "read" }
const READING_COLLABORATOR: FakePerson = { login: "dan", association: "COLLABORATOR" }
const UNCHOSEN_WRITER: FakePerson = {
  login: "eve",
  association: "CONTRIBUTOR",
  permission: "write",
}
const WRITING_BOT: FakePerson = { login: "ci[bot]", bot: true, permission: "write" }

test("a member or a collaborator who may only read the repository is no reviewer; one who may write is", async () => {
  await withPull(async (github, number) => {
    github.submitReview(number, {
      author: READING_MEMBER,
      state: "CHANGES_REQUESTED",
      body: "Rewrite it.",
    })
    github.addReviewComment(number, {
      author: READING_COLLABORATOR,
      body: "And this.",
      path: "src/a.ts",
      line: 1,
    })
    const untrusted = await feedbackOf(github, number)
    expect(untrusted).toEqual({
      changesRequested: false,
      notes: [],
      cursor: untrusted.cursor,
      boundary: ["review-comment:2"],
    })
    expect(untrusted.cursor).toBeString()
    github.submitReview(number, { author: WRITER, state: "CHANGES_REQUESTED", body: "Split it." })
    github.addComment(number, { author: ADMIN, body: "Agreed." })
    const trusted = await feedbackOf(github, number, untrusted.cursor)
    expect(trusted.changesRequested).toBe(true)
    expect(trusted.notes.map(({ author, body }) => ({ author, body }))).toEqual([
      { author: "ben", body: "Split it." },
      { author: "ana", body: "Agreed." },
    ])
  })
})

test("each person the owners chose is asked about once per read; a bot, a deleted account and anyone else never", async () => {
  await withPull(async (github, number) => {
    github.submitReview(number, { author: WRITER, state: "COMMENTED", body: "One." })
    github.addComment(number, { author: READING_MEMBER, body: "Two." })
    github.addComment(number, { author: WRITER, body: "Three." })
    github.submitReview(number, { author: WRITING_BOT, state: "CHANGES_REQUESTED", body: "Lint." })
    github.addComment(number, { author: UNCHOSEN_WRITER, body: "Four." })
    github.addComment(number, { author: null, body: "Ghost." })
    const feedback = await feedbackOf(github, number)
    expect(feedback.changesRequested).toBe(false)
    expect(feedback.notes.map((note) => note.body)).toEqual(["One.", "Three."])
    expect(askedAbout(github).toSorted(compareCodeUnits)).toEqual(["ben", "cleo"])
    const again = await feedbackOf(github, number, feedback.cursor)
    expect(again.notes).toEqual([])
    expect(askedAbout(github).toSorted(compareCodeUnits)).toEqual(["ben", "cleo"])
  })
})

/** A loopback GitHub whose one review asks for changes, and which answers the permission lookup with `permission`. */
function withReviewBy<T>(
  login: string,
  permission: () => Response,
  body: (service: LoopbackService) => Promise<T>,
): Promise<T> {
  const review = {
    id: 1,
    user: { login, type: "User" },
    [AUTHOR_ASSOCIATION_KEY]: "MEMBER",
    body: "Rename it.",
    state: "CHANGES_REQUESTED",
    [SUBMITTED_AT_KEY]: AT,
  }
  return withService((request) => {
    const { pathname } = new URL(request.url)
    if (pathname.endsWith("/permission")) {
      return permission()
    }
    if (pathname.endsWith("/reviews")) {
      return jsonReply([review])
    }
    return jsonReply([])
  }, body)
}

function feedbackFrom(service: LoopbackService) {
  const connection = { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN }
  return githubForge(connection, FAST_LIMITS).feedback(NUMBER, { after: undefined, own: [] })
}

test("an account GitHub does not know is untrusted", async () => {
  const feedback = await withReviewBy(
    "ana",
    () => jsonReply({ message: "Not Found" }, NOT_FOUND),
    feedbackFrom,
  )
  expect(feedback).toEqual({
    changesRequested: false,
    notes: [],
    cursor: AT,
    boundary: ["review:1"],
  })
})

test("a permission lookup that fails any other way fails the read, and one without a permission too", async () => {
  const refused = () => jsonReply({ message: "Resource not accessible" }, FORBIDDEN)
  const failures = await Promise.all(
    [refused, () => jsonReply({}), () => jsonReply({ permission: 1 }), () => jsonReply([])].map(
      (permission) =>
        withReviewBy("ana", permission, async (service) => {
          const message = errorMessage(await rejectionOf(feedbackFrom(service), "feedback"))
          return { message, methods: [...new Set(service.requests.map(({ method }) => method))] }
        }),
    ),
  )
  const malformed = "GitHub answered the repository permission of ana without a permission"
  expect(failures.map(({ message }) => message)).toEqual([
    `GitHub refused GET /repos/${REPOSITORY}/collaborators/ana/permission with 403: Resource not accessible`,
    malformed,
    malformed,
    malformed,
  ])
  expect(failures.flatMap(({ methods }) => methods)).toEqual(["GET", "GET", "GET", "GET"])
})

test("an author's login is encoded into the lookup's path", async () => {
  const targets = await withReviewBy(
    "a/b c?d",
    () => jsonReply({ permission: "write" }),
    async (service) => {
      const feedback = await feedbackFrom(service)
      expect(feedback.changesRequested).toBe(true)
      return service.requests.map((request) => request.target)
    },
  )
  expect(targets).toContain(`/repos/${REPOSITORY}/collaborators/a%2Fb%20c%3Fd/permission`)
})

test("collaborator permission lookups hit the short-TTL cache across repeated polls", async () => {
  await withPull(async (github, number) => {
    github.addComment(number, { author: WRITER, body: "First.", at: "2026-01-01T00:00:00Z" })
    const first = await feedbackOf(github, number)
    expect(first.notes).toHaveLength(1)
    expect(askedAbout(github)).toEqual([WRITER.login])
    github.addComment(number, { author: WRITER, body: "Second.", at: "2026-01-01T00:01:00Z" })
    const second = await feedbackOf(github, number, first.cursor)
    expect(second.notes.map((note) => note.body)).toEqual(["Second."])
    expect(askedAbout(github)).toEqual([WRITER.login])
  })
})
