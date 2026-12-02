import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import { githubForge } from "../src/forgeGithub.ts"
import {
  GITHUB_API_VERSION,
  GITHUB_MEDIA_TYPE,
  GITHUB_USER_AGENT,
  githubApi,
} from "../src/githubApi.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { githubSource } from "../src/sourceGithub.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { FAST_LIMITS, NOT_FOUND, rejectionOf, UNAUTHORIZED } from "./httpServer.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
/** A page size small enough that three issues take two pages. */
const SMALL_PAGE = 2
const LABEL = "makina"
/** GitHub's largest page. */
const MAX_PAGE = 100

/** Run `body` against a fake GitHub serving `pageSize` entries a page at most. */
function withGithub<T>(body: (github: FakeGithub) => Promise<T>, pageSize = MAX_PAGE): Promise<T> {
  return withFakeGithub({ repository: REPOSITORY, token: TOKEN, pageSize }, body)
}

test("every request carries the bearer token, the media type, the API version and the generic user agent", async () => {
  await withGithub(async (github) => {
    await githubSource(github.connection, { labels: [LABEL] }, FAST_LIMITS).items()
    const [request] = github.requests
    expect(request?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
    expect(request?.headers.get("accept")).toBe(GITHUB_MEDIA_TYPE)
    expect(request?.headers.get("x-github-api-version")).toBe(GITHUB_API_VERSION)
    expect(request?.headers.get("user-agent")).toBe(GITHUB_USER_AGENT)
    expect(GITHUB_USER_AGENT).toBe("makina")
    expect(request?.path).toBe(`/repos/${REPOSITORY}/issues`)
  })
})

test("a listing follows GitHub's Link header across pages", async () => {
  await withGithub(async (github) => {
    const numbers = ["one", "two", "three"].map((title) =>
      github.addIssue({ title, labels: [LABEL] }),
    )
    const items = await githubSource(github.connection, { labels: [LABEL] }, FAST_LIMITS).items()
    expect(items.map((item) => item.key)).toEqual(numbers.map(String))
    const pages = github.requests.map((request) => request.query.page)
    expect(pages).toEqual([undefined, "2"])
  }, SMALL_PAGE)
})

test("a refused token fails with GitHub's status and message and never quotes the token", async () => {
  await withGithub(async (github) => {
    const connection = { ...github.connection, token: "wrong-test-token" }
    const error = await rejectionOf(githubForge(connection, FAST_LIMITS).readRequest(1), "read")
    expect(error).toBeInstanceOf(HttpRequestError)
    expect((error as HttpRequestError).status).toBe(UNAUTHORIZED)
    expect(errorMessage(error)).toBe(
      `GitHub refused GET /repos/${REPOSITORY}/pulls/1 with 401: Requires authentication`,
    )
    expect(errorMessage(error)).not.toContain("wrong-test-token")
  })
})

test("a missing repository fails with 404, naming the request, and never quotes the token", async () => {
  await withGithub(async (github) => {
    const connection = { ...github.connection, repository: "octo/missing" }
    const error = await rejectionOf(
      githubSource(connection, { labels: [LABEL] }, FAST_LIMITS).items(),
      "items",
    )
    expect((error as HttpRequestError).status).toBe(NOT_FOUND)
    expect(errorMessage(error)).toBe(
      "GitHub refused GET /repos/octo/missing/issues with 404: Not Found",
    )
    expect(errorMessage(error)).not.toContain(TOKEN)
  })
})

test("a repository that is not owner/name is refused before any request", () => {
  const repositories = ["octo", "octo/widgets/extra", "octo/..", "../widgets", "octo/wid gets"]
  const refusals = repositories.map((repository) => {
    try {
      githubApi({ apiUrl: "https://api.github.com", repository, token: TOKEN })
    } catch (error) {
      return errorMessage(error)
    }
    return "accepted"
  })
  expect(refusals).toEqual(
    repositories.map(
      (repository) =>
        `refused: the GitHub repository "${repository}" is not of the form owner/name`,
    ),
  )
})

test("an http API URL to a host other than loopback is refused and nothing is sent", async () => {
  const connection = { apiUrl: "http://github.example.test", repository: REPOSITORY, token: TOKEN }
  const error = await rejectionOf(githubForge(connection, FAST_LIMITS).readRequest(1), "read")
  expect(errorMessage(error)).toStartWith("refused: the GitHub request GET was not sent")
  expect(errorMessage(error)).not.toContain(TOKEN)
})

test("a request honors its caller's abort and sends nothing once aborted", async () => {
  await withGithub(async (github) => {
    const controller = new AbortController()
    controller.abort(new Error("stopped"))
    const source = githubSource(github.connection, { labels: [LABEL] }, FAST_LIMITS)
    const error = await rejectionOf(source.items(controller.signal), "items")
    expect(errorMessage(error)).toBe("stopped")
    expect(github.requests).toEqual([])
  })
})
