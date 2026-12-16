import { expect, test } from "bun:test"
import { MAX_SERVICE_PAGES } from "../src/httpClient.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { itemDigest } from "../src/intakeText.ts"
import { MAX_ISSUE_KEY_LENGTH } from "../src/jiraApi.ts"
import { MAX_GET_JQL_LENGTH, OLDEST_FIRST, SEARCH_PAGE_SIZE } from "../src/jiraSearch.ts"
import { jiraSource } from "../src/sourceJira.ts"
import type { JiraDeployment } from "../src/types.ts"
import { MAX_ITEM_BODY_CHARACTERS } from "../src/workSource.ts"
import { type FakeJira, withFakeJira } from "./fakeJira.ts"
import { FAST_LIMITS, NOT_FOUND, rejectionOf, UNAUTHORIZED } from "./httpServer.ts"
import { EMAIL, JIRA_LIMITS, jiraOptions, quotedSecrets, TOKEN } from "./sourceJiraFixture.ts"

const DEPLOYMENTS: readonly JiraDeployment[] = ["cloud", "datacenter"]
/** Issues on a small page, so a listing of five takes three pages. */
const SMALL_PAGE = 2
/** Issues listed across pages of SMALL_PAGE. */
const LISTED_ISSUES = 5
/** Issues that take two pages of SMALL_PAGE. */
const TWO_PAGES_OF_ISSUES = SMALL_PAGE + 1
/** Number of clauses used to exceed the GET JQL length threshold in tests. */
const LONG_JQL_CONDITIONS = 100
/** Project key used in the long JQL pagination test. */
const OVERLONG_PROJECT_KEY = "B".repeat(MAX_ISSUE_KEY_LENGTH)
/** Issues past the client's page cap at one issue per page. */
const PAST_THE_CAP = MAX_SERVICE_PAGES + 2

const SEARCH_PATHS: Readonly<Record<JiraDeployment, string>> = {
  cloud: "/rest/api/2/search/jql",
  datacenter: "/rest/api/2/search",
}

/** The first request of a listing: Cloud checks its query before it searches. */
const FIRST_REQUESTS: Readonly<Record<JiraDeployment, string>> = {
  cloud: "POST /rest/api/2/jql/parse",
  datacenter: `GET ${SEARCH_PATHS.datacenter}`,
}

function addIssues(jira: FakeJira, count: number): void {
  for (let index = 1; index <= count; index += 1) {
    jira.addIssue({ key: `ABC-${index}`, summary: `Issue ${index}`, description: `Body ${index}` })
  }
}

function listed(jira: FakeJira, jql: string): ReturnType<ReturnType<typeof jiraSource>["items"]> {
  return jiraSource(jira.connection, { jql }, JIRA_LIMITS).items()
}

test.each(DEPLOYMENTS)(
  "%s: every issue is listed across pages, in the order Jira returns them",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment, SMALL_PAGE), async (jira) => {
      addIssues(jira, LISTED_ISSUES)
      const items = await listed(jira, "project = ABC")
      expect(items.map((item) => item.key)).toEqual(["ABC-1", "ABC-2", "ABC-3", "ABC-4", "ABC-5"])
      expect(items[0]).toEqual({
        key: "ABC-1",
        title: "Issue 1",
        body: "Body 1",
        url: `${jira.url}/browse/ABC-1`,
      })
      expect(jira.calls()).toHaveLength(Math.ceil(LISTED_ISSUES / SMALL_PAGE))
      const [first] = jira.calls()
      expect(first?.method).toBe("GET")
      expect(first?.path).toBe(SEARCH_PATHS[deployment])
      expect(first?.query.get("fields")).toBe("summary,description")
      expect(first?.query.get("maxResults")).toBe(String(SEARCH_PAGE_SIZE))
      expect(first?.headers.get("accept")).toBe("application/json")
      expect(first?.headers.get("user-agent")).toBe("makina")
    })
  },
)

test("cloud: the listing pages by nextPageToken and sends the account's basic credential", async () => {
  await withFakeJira(jiraOptions("cloud", SMALL_PAGE), async (jira) => {
    addIssues(jira, TWO_PAGES_OF_ISSUES)
    await listed(jira, "project = ABC")
    const searches = jira.calls()
    expect(searches.map((request) => request.query.get("nextPageToken"))).toEqual([null, "page-2"])
    const expected = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`
    expect(jira.requests.map((request) => request.headers.get("authorization"))).toEqual([
      expected,
      expected,
      expected,
    ])
  })
})

test("datacenter: the listing pages by startAt and sends the token as a bearer credential", async () => {
  await withFakeJira(jiraOptions("datacenter", SMALL_PAGE), async (jira) => {
    addIssues(jira, TWO_PAGES_OF_ISSUES)
    await listed(jira, "project = ABC")
    expect(jira.requests.map((request) => request.query.get("startAt"))).toEqual(["0", "2"])
    expect(jira.requests[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
  })
})

test.each(DEPLOYMENTS)("%s: a listing past the page cap ends at the cap", async (deployment) => {
  await withFakeJira(jiraOptions(deployment, 1), async (jira) => {
    addIssues(jira, PAST_THE_CAP)
    const items = await listed(jira, "project = ABC")
    expect(items).toHaveLength(MAX_SERVICE_PAGES)
    expect(jira.calls()).toHaveLength(MAX_SERVICE_PAGES)
  })
})

test.each(DEPLOYMENTS)("%s: an empty listing is one request and no item", async (deployment) => {
  await withFakeJira(jiraOptions(deployment), async (jira) => {
    expect(await listed(jira, "project = ABC")).toEqual([])
    expect(jira.calls()).toHaveLength(1)
  })
})

const QUERIES: readonly (readonly [string, string])[] = [
  ["project = ABC", `project = ABC ${OLDEST_FIRST}`],
  ["  project = ABC  ", `project = ABC ${OLDEST_FIRST}`],
  ['summary ~ "order by"', `summary ~ "order by" ${OLDEST_FIRST}`],
  ["summary ~ 'ORDER BY' AND labels = x", `summary ~ 'ORDER BY' AND labels = x ${OLDEST_FIRST}`],
  ['summary ~ "say \\"order by\\""', `summary ~ "say \\"order by\\"" ${OLDEST_FIRST}`],
  ["project = ABC ORDER BY priority DESC", "project = ABC ORDER BY priority DESC"],
  ["project = ABC order\n  by created", "project = ABC order\n  by created"],
  ['summary ~ "x" Order By rank', 'summary ~ "x" Order By rank'],
]

test.each(
  DEPLOYMENTS.flatMap((deployment) => QUERIES.map(([jql, sent]) => [deployment, jql, sent])),
)("%s: the query %p is sent as %p", async (deployment, jql, sent) => {
  await withFakeJira(jiraOptions(deployment as JiraDeployment), async (jira) => {
    await listed(jira, jql)
    expect(jira.queries).toEqual([sent])
  })
})

test.each(DEPLOYMENTS)(
  "%s: an absent description is empty and a long one is cut but counted whole for retries",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      jira.addIssue({ key: "ABC-1", summary: "No description", description: null })
      jira.addIssue({ key: "ABC-2", summary: "Plain", description: "Line one\n\n*bold* line two" })
      const side = "x".repeat(MAX_ITEM_BODY_CHARACTERS)
      jira.addIssue({ key: "ABC-3", summary: "Long", description: `start ${side}a${side} end` })
      jira.addIssue({ key: "ABC-4", summary: "Long", description: `start ${side}b${side} end` })
      const [absent, plain, long, changed] = await listed(jira, "project = ABC")
      expect(long?.body).toBe(changed?.body)
      expect(itemDigest(long)).not.toBe(itemDigest(changed))
      expect(absent?.body).toBe("")
      expect(plain?.body).toBe("Line one\n\n*bold* line two")
      expect(long?.body.length).toBeLessThanOrEqual(MAX_ITEM_BODY_CHARACTERS)
      expect(long?.body.startsWith("start x")).toBe(true)
      expect(long?.body.endsWith("x end")).toBe(true)
    })
  },
)

test.each(DEPLOYMENTS)("%s: a comment is posted as text on the issue", async (deployment) => {
  await withFakeJira(jiraOptions(deployment), async (jira) => {
    jira.addIssue({ key: "ABC-7", summary: "Seven" })
    const source = jiraSource(jira.connection, { jql: "project = ABC" }, JIRA_LIMITS)
    const item = { key: "ABC-7", title: "Seven", body: "", url: `${jira.url}/browse/ABC-7` }
    await source.comment(item, "makina took this issue")
    expect(jira.issue("ABC-7").comments).toEqual(["makina took this issue"])
    const posted = jira.requests.at(-1)
    expect(posted?.method).toBe("POST")
    expect(posted?.path).toBe("/rest/api/2/issue/ABC-7/comment")
    expect(posted?.body).toEqual({ body: "makina took this issue" })
  })
})

test("the source is named Jira", async () => {
  await withFakeJira(jiraOptions("cloud"), (jira) => {
    const source = jiraSource(jira.connection, { jql: "project = ABC" })
    expect(source.name).toBe("Jira")
    expect(jira.requests).toEqual([])
    return Promise.resolve()
  })
})

test.each([undefined, "", "  "])(
  "a cloud connection with the email %p is refused when built",
  (email) => {
    const build = (): unknown =>
      jiraSource(
        { site: "https://example.test", deployment: "cloud", email, token: TOKEN },
        { jql: "x" },
      )
    expect(build).toThrow("refused: a Jira Cloud connection needs the account email")
    expect(build).not.toThrow(TOKEN)
  },
)

test.each(DEPLOYMENTS)(
  "%s: a refused credential fails with 401 and Jira's message, naming no secret",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      jira.addIssue({ key: "ABC-1", summary: "One" })
      const connection = { ...jira.connection, token: "wrong-test-token" }
      const error = await rejectionOf(
        jiraSource(connection, { jql: "project = ABC" }, FAST_LIMITS).items(),
        "a listing with a wrong token",
      )
      expect(error).toBeInstanceOf(HttpRequestError)
      expect((error as HttpRequestError).status).toBe(UNAUTHORIZED)
      expect((error as Error).message).toStartWith(
        `Jira refused ${FIRST_REQUESTS[deployment]} with 401`,
      )
      expect((error as Error).message).toContain("You are not authenticated")
      expect(quotedSecrets(error, ["wrong-test-token", EMAIL])).toEqual([])
    })
  },
)

test.each(DEPLOYMENTS)(
  "%s: a comment on a missing issue fails with 404 and Jira's message",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      const source = jiraSource(jira.connection, { jql: "project = ABC" }, FAST_LIMITS)
      const item = { key: "ABC-404", title: "Gone", body: "", url: `${jira.url}/browse/ABC-404` }
      const error = await rejectionOf(source.comment(item, "hello"), "a comment on a missing issue")
      expect((error as HttpRequestError).status).toBe(NOT_FOUND)
      expect((error as Error).message).toBe(
        "Jira refused POST /rest/api/2/issue/ABC-404/comment with 404: Issue does not exist or you do not have permission to see it.",
      )
      expect(quotedSecrets(error, [TOKEN, EMAIL])).toEqual([])
    })
  },
)

test.each([
  "abc-1",
  "ABC-1/../../myself",
  "ABC-1?x=1",
  "ABC-0",
  "ABC",
  "",
  `A${OVERLONG_PROJECT_KEY}-1`,
])("the item key %p is refused before any request", async (key) => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    const source = jiraSource(jira.connection, { jql: "x", started: "Start" }, JIRA_LIMITS)
    const item = { key, title: "t", body: "", url: "u" }
    const commented = await rejectionOf(source.comment(item, "hello"), "a comment")
    const marked = await rejectionOf(source.mark(item, "started"), "a mark")
    expect((commented as Error).message).toStartWith("refused: the Jira issue key")
    expect((marked as Error).message).toStartWith("refused: the Jira issue key")
    expect(jira.requests).toEqual([])
  })
})

test.each(DEPLOYMENTS)(
  "%s: JQL longer than MAX_GET_JQL_LENGTH switches to paginated POST search",
  async (deployment) => {
    await withFakeJira({ ...jiraOptions(deployment), pageSize: 1 }, async (jira) => {
      jira.addIssue({ key: "ABC-1", summary: "First" })
      jira.addIssue({ key: "ABC-2", summary: "Second" })
      const clauses = Array.from({ length: LONG_JQL_CONDITIONS }, (_, i) => `labels = l${i}`).join(
        " OR ",
      )
      const longJql = `project = ABC AND (${clauses})`
      expect(longJql.length).toBeGreaterThan(MAX_GET_JQL_LENGTH)
      const items = await jiraSource(jira.connection, { jql: longJql }, JIRA_LIMITS).items()
      expect(items.map((item) => item.key)).toEqual(["ABC-1", "ABC-2"])
      const searchRequests = jira.requests.filter((request) => request.path.includes("/search"))
      expect(searchRequests).toHaveLength(TWO_PAGES_OF_ISSUES - 1)
      expect(searchRequests.every((request) => request.method === "POST")).toBe(true)
    })
  },
)

test("postSearchPages fails malformed when a server repeats a Cloud nextPageToken cursor", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    jira.addIssue({ key: "ABC-1", summary: "First" })
    const stuckToken = "repeat-token"
    jira.replyWith((request) => {
      if (request.method === "POST" && request.path.endsWith("/search/jql")) {
        return Response.json({
          issues: [{ key: "ABC-1", fields: { summary: "First", description: null } }],
          nextPageToken: stuckToken,
        })
      }
    })
    const clauses = Array.from({ length: LONG_JQL_CONDITIONS }, (_, i) => `labels = l${i}`).join(
      " OR ",
    )
    const error = await rejectionOf(
      listed(jira, `project = ABC AND (${clauses})`),
      "repeated cursor",
    )
    expect((error as Error).message).toContain("new page cursor")
  })
})
