import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import { githubForge } from "../src/forgeGithub.ts"
import {
  defaultGithubApiVersion,
  ENTERPRISE_SERVER_API_VERSION,
  GITHUB_API_VERSION,
  GITHUB_MEDIA_TYPE,
  GITHUB_USER_AGENT,
  githubApi,
} from "../src/githubApi.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { githubSource } from "../src/sourceGithub.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { BAD_REQUEST, FAST_LIMITS, NOT_FOUND, rejectionOf, UNAUTHORIZED } from "./httpServer.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
/** A page size small enough that three issues take two pages. */
const SMALL_PAGE = 2
const LABEL = "makina"
/** GitHub's largest page. */
const MAX_PAGE = 100
/** Where a GitHub Enterprise Server serves its REST API. */
const ENTERPRISE_API_PATH = "/api/v3"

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
    expect(request?.headers.get("x-github-api-version")).toBe(ENTERPRISE_SERVER_API_VERSION)
    expect(request?.headers.get("user-agent")).toBe(GITHUB_USER_AGENT)
    expect(GITHUB_USER_AGENT).toBe("makina")
    expect(request?.path).toBe(`/repos/${REPOSITORY}/issues`)
  })
})

test("github.com's own API is asked for the newest version, and every other address for the one an Enterprise Server serves", () => {
  expect(GITHUB_API_VERSION).toBe("2026-03-10")
  expect(ENTERPRISE_SERVER_API_VERSION).toBe("2022-11-28")
  for (const url of ["https://api.github.com", "https://API.GitHub.com/"]) {
    expect(defaultGithubApiVersion(url)).toBe(GITHUB_API_VERSION)
  }
  for (const url of [
    "https://ghe.example.com/api/v3",
    "https://api.octocorp.ghe.com",
    "https://api.github.com.example.com",
    "http://127.0.0.1:8080",
    "not a URL",
  ]) {
    expect(defaultGithubApiVersion(url)).toBe(ENTERPRISE_SERVER_API_VERSION)
  }
})

test("an Enterprise Server under /api/v3 that serves the older version alone is read page by page", async () => {
  const options = {
    repository: REPOSITORY,
    token: TOKEN,
    pageSize: SMALL_PAGE,
    apiPath: ENTERPRISE_API_PATH,
    apiVersions: [ENTERPRISE_SERVER_API_VERSION],
  }
  await withFakeGithub(options, async (github) => {
    const numbers = ["one", "two", "three"].map((title) =>
      github.addIssue({ title, labels: [LABEL] }),
    )
    const items = await githubSource(github.connection, { labels: [LABEL] }, FAST_LIMITS).items()
    expect(items.map((item) => item.key)).toEqual(numbers.map(String))
    expect(github.requests.map((request) => request.path)).toEqual([
      `${ENTERPRISE_API_PATH}/repos/${REPOSITORY}/issues`,
      `${ENTERPRISE_API_PATH}/repos/${REPOSITORY}/issues`,
    ])
    expect(github.requests.map((request) => request.query.page)).toEqual([undefined, "2"])
  })
})

test("a version the settings name is the one asked for, and one the server does not serve is refused in GitHub's words", async () => {
  const options = {
    repository: REPOSITORY,
    token: TOKEN,
    apiPath: ENTERPRISE_API_PATH,
    apiVersions: [ENTERPRISE_SERVER_API_VERSION],
  }
  await withFakeGithub(options, async (github) => {
    const connection = { ...github.connection, apiVersion: GITHUB_API_VERSION }
    const error = await rejectionOf(
      githubSource(connection, { labels: [LABEL] }, FAST_LIMITS).items(),
      "list",
    )
    expect(error).toBeInstanceOf(HttpRequestError)
    expect((error as HttpRequestError).status).toBe(BAD_REQUEST)
    // The failure quotes no header value, so the version asked for is redacted; the ones served are named.
    expect(errorMessage(error)).toBe(
      `GitHub refused GET ${ENTERPRISE_API_PATH}/repos/${REPOSITORY}/issues with 400: The version you specified in the "X-GitHub-Api-Version" request header, "[redacted]", is not a supported version. The following versions are currently supported: "2022-11-28".`,
    )
    // A refusal is not retried: the server would answer the same.
    expect(github.requests).toHaveLength(1)
    expect(github.requests[0]?.headers.get("x-github-api-version")).toBe(GITHUB_API_VERSION)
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
