import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import {
  AUTHOR_ASSOCIATION_KEY,
  CREATED_AT_KEY,
  HTML_URL_KEY,
  MERGE_COMMIT_SHA_KEY,
  PULL_REQUEST_REVIEW_ID_KEY,
  SUBMITTED_AT_KEY,
} from "../src/externalKeys.ts"
import { githubForge } from "../src/forgeGithub.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { githubSource } from "../src/sourceGithub.ts"
import {
  FAST_LIMITS,
  jsonReply,
  type LoopbackService,
  rejectionOf,
  withService,
} from "./httpServer.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
const NUMBER = 7
const HEAD = "1111111111111111111111111111111111111111"
const AT = "2026-01-01T00:00:00Z"

const PULL = {
  number: NUMBER,
  [HTML_URL_KEY]: "https://github.example.test/octo/widgets/pull/7",
  state: "open",
  head: { sha: HEAD },
  base: { ref: "main" },
  merged: false,
  mergeable: null,
  [MERGE_COMMIT_SHA_KEY]: null,
}

const PERSON = { login: "ana", type: "User" }

/**
 * The failure kind and message of one read against a service answering `body` to the requests whose path
 * ends with `path`, and an empty list to any other.
 */
function failureOf(
  body: unknown,
  read: (service: LoopbackService) => Promise<unknown>,
  path = "",
): Promise<string> {
  return withService(
    (request) => {
      if (new URL(request.url).pathname.endsWith(path)) {
        return jsonReply(body)
      }
      return jsonReply([])
    },
    async (service) => {
      const error = await rejectionOf(read(service), "read")
      if (!(error instanceof HttpRequestError)) {
        return `not an HttpRequestError: ${errorMessage(error)}`
      }
      return `${error.kind}: ${error.message}`
    },
  )
}

function connection(service: LoopbackService) {
  return { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN }
}

const readPull = (service: LoopbackService) =>
  githubForge(connection(service), FAST_LIMITS).readRequest(NUMBER)

test("a pull request reply without a needed field, or with it mistyped, names the pull request and the field", async () => {
  const cases: [unknown, string][] = [
    [{ ...PULL, head: undefined }, "a head commit"],
    [{ ...PULL, head: { sha: 1 } }, "a head commit"],
    [{ ...PULL, base: undefined }, "a base branch"],
    [{ ...PULL, base: { ref: null } }, "a base branch"],
    [{ ...PULL, state: "draft" }, "a state of open or closed"],
    [{ ...PULL, merged: "yes" }, "a merged flag"],
    [{ ...PULL, mergeable: "maybe" }, "a mergeable flag"],
    [{ ...PULL, [HTML_URL_KEY]: undefined }, "a web URL"],
    [{ ...PULL, number: "7" }, "a number"],
    [{ ...PULL, merged: true, [MERGE_COMMIT_SHA_KEY]: 1 }, "a merge commit"],
    [[PULL], "a pull request"],
  ]
  const messages = await Promise.all(cases.map(([body]) => failureOf(body, readPull)))
  expect(messages).toEqual(
    cases.map(([, what]) => `malformed: GitHub answered the pull request 7 without ${what}`),
  )
})

test("a listing page that is not a list names the listing", async () => {
  const message = await failureOf({ items: [] }, (service) =>
    githubForge(connection(service), FAST_LIMITS).findRequest("feature"),
  )
  expect(message).toBe(
    "malformed: GitHub answered the open pull requests of branch feature with a page that is not a list",
  )
})

test("a posted comment answered without its id is a failure, since nothing else tells it from a reviewer's", async () => {
  const comment = (service: LoopbackService) =>
    githubForge(connection(service), FAST_LIMITS).comment(NUMBER, "Pushed.")
  const messages = await Promise.all([
    failureOf([], comment, "/issues/7/comments"),
    failureOf({ body: "Pushed." }, comment, "/issues/7/comments"),
    failureOf({ id: "12" }, comment, "/issues/7/comments"),
  ])
  const subject = "malformed: GitHub answered the new comment on pull request 7 without"
  expect(messages).toEqual([
    `${subject} a comment`,
    `${subject} a comment id`,
    `${subject} a comment id`,
  ])
})

test("a malformed review or comment names the listing and the field", async () => {
  const feedback = (service: LoopbackService) =>
    githubForge(connection(service), FAST_LIMITS).feedback(NUMBER, { after: undefined, own: [] })
  const author = { user: PERSON, [AUTHOR_ASSOCIATION_KEY]: "OWNER", body: "" }
  const review = { id: 1, ...author, state: "APPROVED", [SUBMITTED_AT_KEY]: AT }
  const comment = { id: 2, ...author, [CREATED_AT_KEY]: AT }
  const reviews = ["/reviews", "the reviews of pull request 7 without"]
  const lineComments = ["/pulls/7/comments", "the review comments of pull request 7 without"]
  const comments = ["/issues/7/comments", "the comments of pull request 7 without"]
  const cases: [unknown, string[], string][] = [
    [[{ ...review, [SUBMITTED_AT_KEY]: undefined }], reviews, "a review submission time"],
    [[{ ...review, [SUBMITTED_AT_KEY]: "yesterday" }], reviews, "a review submission time"],
    [[{ ...review, state: 1 }], reviews, "a review state"],
    [[{ ...review, user: { type: "User" } }], reviews, "an author login"],
    [[{ ...review, user: "ana" }], reviews, "an author"],
    [[{ ...review, [AUTHOR_ASSOCIATION_KEY]: undefined }], reviews, "an author association"],
    [[{ ...review, id: "1" }], reviews, "a review id"],
    [[{ ...comment, line: 1 }], lineComments, "a file path"],
    [[{ ...comment, path: "a.ts", line: "1" }], lineComments, "a line number"],
    [[{ ...comment, [PULL_REQUEST_REVIEW_ID_KEY]: "1" }], lineComments, "a review id"],
    [[{ ...comment, body: 1 }], comments, "a body"],
    [[{ ...comment, [CREATED_AT_KEY]: undefined }], comments, "a comment creation time"],
  ]
  const messages = await Promise.all(
    cases.map(([body, [path = ""]]) => failureOf(body, feedback, path)),
  )
  expect(messages).toEqual(
    cases.map(([, [, subject], what]) => `malformed: GitHub answered ${subject} ${what}`),
  )
})

test("a malformed issue names the listing and the field", async () => {
  const items = (service: LoopbackService) =>
    githubSource(connection(service), { labels: ["makina"] }, FAST_LIMITS).items()
  const issue = {
    number: 3,
    title: "Add a widget",
    body: null,
    [HTML_URL_KEY]: "https://x.test/3",
    labels: [{ name: "makina" }],
    assignees: [],
    milestone: null,
  }
  const cases: [unknown, string][] = [
    [[{ ...issue, title: undefined }], "an issue title"],
    [[{ ...issue, body: 2 }], "an issue body"],
    [[{ ...issue, number: 0 }], "an issue number"],
    [[{ ...issue, [HTML_URL_KEY]: null }], "an issue web URL"],
    [["issue"], "an issue"],
    [[{ ...issue, labels: undefined }], "an issue's labels list"],
    [[{ ...issue, labels: [null] }], "an issue's labels"],
    [[{ ...issue, labels: [{ name: null }] }], "an issue's labels name"],
    [[{ ...issue, assignees: "octocat" }], "an issue's assignees list"],
    [[{ ...issue, assignees: [{ id: 1 }] }], "an issue's assignees login"],
    [[{ ...issue, milestone: "Sprint 12" }], "an issue's milestone"],
    [[{ ...issue, milestone: { number: 1 } }], "an issue's milestone title"],
  ]
  const messages = await Promise.all(cases.map(([body]) => failureOf(body, items)))
  expect(messages).toEqual(
    cases.map(
      ([, what]) =>
        `malformed: GitHub answered the open issues the source's filter selects without ${what}`,
    ),
  )
})
