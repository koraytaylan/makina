import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import {
  HTML_URL_KEY,
  PARENT_ISSUE_URL_KEY,
  PULL_REQUEST_KEY,
  REPOSITORY_URL_KEY,
  SUB_ISSUES_SUMMARY_KEY,
} from "../src/externalKeys.ts"
import { NOT_MODIFIED_STATUS } from "../src/httpAttempt.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { githubSource } from "../src/sourceGithub.ts"
import type { WorkItem } from "../src/workSource.ts"
import { FAST_LIMITS, jsonReply, NOT_FOUND, OK, rejectionOf, withService } from "./httpServer.ts"
import { required } from "./required.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
const LABEL = "makina"
const API = "https://api.github.example.test/repos"
const HERE = `${API}/${REPOSITORY}`
const ELSEWHERE = `${API}/octo/gadgets`
/** The issue every reply here selects. */
const PARENT = 3
/** Its sub-issues. */
const FIRST = 4
const SECOND = 5
const PARENT_PATH = `/repos/${REPOSITORY}/issues/${PARENT}`
const SUB_ISSUES_PATH = `${PARENT_PATH}/sub_issues`

/** An issue as GitHub's listing writes it, in the repository at `repository`. */
function issue(number: number, repository: string = HERE): Record<string, unknown> {
  return {
    number,
    title: `Issue ${number}`,
    body: `Body ${number}`,
    state: "open",
    [HTML_URL_KEY]: `https://github.example.test/issues/${number}`,
    labels: [{ name: LABEL }],
    assignees: [],
    milestone: null,
    url: `${repository}/issues/${number}`,
    [REPOSITORY_URL_KEY]: repository,
    [PARENT_ISSUE_URL_KEY]: null,
    [SUB_ISSUES_SUMMARY_KEY]: { total: 0, completed: 0 },
  }
}

/** The selected issue, counting `total` sub-issues. */
function parent(total = 1): Record<string, unknown> {
  return { ...issue(PARENT), [SUB_ISSUES_SUMMARY_KEY]: { total, completed: 0 } }
}

/**
 * The source's items against a service that answers the issues listing with `listed` and the
 * sub-issue listing of any issue with `subIssues`.
 */
function itemsOver(listed: unknown, subIssues: unknown): Promise<readonly WorkItem[]> {
  return withService(
    (request) => {
      if (new URL(request.url).pathname.endsWith("/sub_issues")) {
        return jsonReply(subIssues)
      }
      return jsonReply(listed)
    },
    (service) =>
      githubSource(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        { labels: [LABEL] },
        FAST_LIMITS,
      ).items(),
  )
}

/** The kind and message of the failure of {@link itemsOver}. */
async function failureOver(listed: unknown, subIssues: unknown): Promise<string> {
  const error = await rejectionOf(itemsOver(listed, subIssues), "items")
  if (!(error instanceof HttpRequestError)) {
    return `not an HttpRequestError: ${errorMessage(error)}`
  }
  return `${error.kind}: ${error.message}`
}

test("an open sub-issue of another repository refuses its item, by its web address", async () => {
  const foreign = issue(FIRST, ELSEWHERE)
  const [item] = await itemsOver([parent(2)], [foreign, issue(FIRST)])
  expect(item?.refusal).toBe(
    `its open sub-issues must be in the same repository to be read and closed with it, and these are not: ${String(foreign[HTML_URL_KEY])}`,
  )
  expect(item?.parts).toBeUndefined()
})

test("an open sub-issue whose reply names no repository is not taken for one of this repository", async () => {
  const unplaced = { ...issue(FIRST), [REPOSITORY_URL_KEY]: undefined }
  const [item] = await itemsOver([parent()], [unplaced])
  expect(item?.refusal).toContain("must be in the same repository")
  const [nowhere] = await itemsOver(
    [{ ...parent(), [REPOSITORY_URL_KEY]: undefined }],
    [{ ...issue(FIRST), [REPOSITORY_URL_KEY]: undefined }],
  )
  expect(nowhere?.refusal).toContain("must be in the same repository")
})

test("a closed sub-issue of another repository is left out, and an item left with none has no parts", async () => {
  const closedElsewhere = { ...issue(FIRST, ELSEWHERE), state: "closed" }
  const [item] = await itemsOver([parent(2)], [closedElsewhere, issue(SECOND)])
  expect(item?.refusal).toBeUndefined()
  expect(item?.parts?.map((part) => part.key)).toEqual([String(SECOND)])
  const [bare] = await itemsOver([parent()], [closedElsewhere])
  expect(bare).toEqual({
    key: String(PARENT),
    title: `Issue ${PARENT}`,
    body: `Body ${PARENT}`,
    url: `https://github.example.test/issues/${PARENT}`,
  })
})

test("a pull request among the sub-issues is skipped", async () => {
  const pull = { ...issue(FIRST), [PULL_REQUEST_KEY]: { url: "https://x.test/pulls/4" } }
  const [item] = await itemsOver([parent()], [pull, issue(SECOND)])
  expect(item?.parts?.map((part) => part.key)).toEqual([String(SECOND)])
})

test.each([
  {
    cause: "an empty list",
    listedParts: [],
    refreshedParent: { ...parent(2), [SUB_ISSUES_SUMMARY_KEY]: undefined },
    message: `GitHub reports 2 sub-issues for issue #${PARENT} but listed 0 after a refresh.`,
  },
  {
    cause: "a repeated sub-issue",
    listedParts: [issue(FIRST), issue(FIRST)],
    refreshedParent: parent(2),
    message: `GitHub repeated sub-issues for issue #${PARENT} after a refresh (1 unique, 2 listed, 2 reported).`,
  },
])("$cause defers intake after one read-only refresh", async (scenario) => {
  await withService(
    (request) => {
      const { pathname } = new URL(request.url)
      if (pathname === SUB_ISSUES_PATH) {
        return jsonReply(scenario.listedParts)
      }
      if (pathname === PARENT_PATH) {
        return jsonReply(scenario.refreshedParent)
      }
      return jsonReply([parent(2)])
    },
    async (service) => {
      const source = githubSource(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        { labels: [LABEL] },
        FAST_LIMITS,
      )
      const [item] = await source.items(undefined, { includeParts: false })
      const hydrate = required(source.withParts, "the GitHub source's withParts")
      const error = await rejectionOf(hydrate(required(item, "the selected issue")), "withParts")
      expect(error).toBeInstanceOf(HttpRequestError)
      expect(error).toHaveProperty("kind", "malformed")
      expect(errorMessage(error)).toBe(
        `${scenario.message} Check that the configured GitHub credential can see every sub-issue, then retry intake.`,
      )
      expect(service.requests.map(({ method, target }) => [method, target.split("?")[0]])).toEqual([
        ["GET", `/repos/${REPOSITORY}/issues`],
        ["GET", SUB_ISSUES_PATH],
        ["GET", PARENT_PATH],
        ["GET", SUB_ISSUES_PATH],
      ])
    },
  )
})

test("a count mismatch uses the refreshed issue and an uncached sub-issue list", async () => {
  let changed = false
  const ifNoneMatch: (string | null)[] = []
  await withService(
    (request) => {
      const { pathname } = new URL(request.url)
      if (pathname === SUB_ISSUES_PATH) {
        const etag = request.headers.get("if-none-match")
        ifNoneMatch.push(etag)
        if (etag !== null) {
          return new Response(null, { status: NOT_MODIFIED_STATUS })
        }
        if (changed) {
          return jsonReply([issue(SECOND)])
        }
        return jsonReply([issue(FIRST)], OK, { etag: '"old-parts"' })
      }
      if (pathname === PARENT_PATH) {
        return jsonReply({
          ...parent(),
          title: "Changed",
          body: "Updated",
          [HTML_URL_KEY]: "https://example.test/updated",
        })
      }
      if (changed) {
        return jsonReply([parent(2)])
      }
      return jsonReply([parent()])
    },
    async (service) => {
      const source = githubSource(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        { labels: [LABEL] },
        FAST_LIMITS,
      )
      const [first] = await source.items()
      expect(first?.parts?.map((part) => part.key)).toEqual([String(FIRST)])
      changed = true
      const [updated] = await source.items()
      expect(updated).toMatchObject({
        title: "Changed",
        body: "Updated",
        url: "https://example.test/updated",
      })
      expect(updated?.parts?.map((part) => part.key)).toEqual([String(SECOND)])
      expect(ifNoneMatch).toEqual([null, '"old-parts"', null])
    },
  )
})

test("a reply without the sub-issue fields, as an older server's, reads an issue without parts", async () => {
  const old = { ...issue(PARENT), [SUB_ISSUES_SUMMARY_KEY]: undefined, url: undefined }
  const older = { ...issue(FIRST), [SUB_ISSUES_SUMMARY_KEY]: null, [PARENT_ISSUE_URL_KEY]: null }
  const items = await itemsOver([old, older], [issue(SECOND)])
  expect(items.map((item) => [item.key, item.parts, item.refusal])).toEqual([
    [String(PARENT), undefined, undefined],
    [String(FIRST), undefined, undefined],
  ])
})

test("a malformed sub-issue field names its listing and the field", async () => {
  const listing = "GitHub answered the open issues the source's filter selects without"
  const subListing = `GitHub answered the sub-issues of issue ${PARENT} without`
  const cases: [unknown, unknown, string][] = [
    [[{ ...parent(), [SUB_ISSUES_SUMMARY_KEY]: 2 }], [], `${listing} an issue's sub-issue count`],
    [
      [{ ...parent(), [SUB_ISSUES_SUMMARY_KEY]: { total: -1 } }],
      [],
      `${listing} an issue's sub-issue count`,
    ],
    [
      [{ ...parent(), [SUB_ISSUES_SUMMARY_KEY]: { total: "1" } }],
      [],
      `${listing} an issue's sub-issue count`,
    ],
    [[{ ...parent(), url: 1 }], [], `${listing} an issue address`],
    [[{ ...parent(), [REPOSITORY_URL_KEY]: 1 }], [], `${listing} an issue's repository address`],
    [[{ ...parent(), [PARENT_ISSUE_URL_KEY]: 1 }], [], `${listing} an issue's parent address`],
    [[parent()], [{ ...issue(FIRST), state: "pending" }], `${subListing} an issue state`],
    [[parent()], [{ ...issue(FIRST), state: undefined }], `${subListing} an issue state`],
    [[parent()], [{ ...issue(FIRST), title: null }], `${subListing} an issue title`],
    [[parent()], ["issue"], `${subListing} an issue`],
    [
      [parent()],
      { issues: [] },
      `GitHub answered the sub-issues of issue ${PARENT} with a page that is not a list`,
    ],
  ]
  const messages = await Promise.all(
    cases.map(([listed, subIssues]) => failureOver(listed, subIssues)),
  )
  expect(messages).toEqual(cases.map(([, , message]) => `malformed: ${message}`))
})

test("a sub-issue listing the service refuses fails the reading, never an item without its parts", async () => {
  const error = await rejectionOf(
    withService(
      (request) => {
        if (new URL(request.url).pathname.endsWith("/sub_issues")) {
          return jsonReply({ message: "Not Found" }, NOT_FOUND)
        }
        return jsonReply([parent()])
      },
      (service) =>
        githubSource(
          { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
          { labels: [LABEL] },
          FAST_LIMITS,
        ).items(),
    ),
    "items",
  )
  expect(error).toBeInstanceOf(HttpRequestError)
  expect((error as HttpRequestError).status).toBe(NOT_FOUND)
})
