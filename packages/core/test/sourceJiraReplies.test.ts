import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import { MAX_GET_QUERY_LENGTH, OLDEST_FIRST } from "../src/jiraSearch.ts"
import { jiraSource } from "../src/sourceJira.ts"
import type { JiraDeployment } from "../src/types.ts"
import { MAX_PAGE_TOKEN_CHARACTERS } from "../src/workSource.ts"
import { type FakeJira, withFakeJira } from "./fakeJira.ts"
import { jsonReply, rejectionOf } from "./httpServer.ts"
import { EMAIL, JIRA_LIMITS, jiraOptions, quotedSecrets, TOKEN } from "./sourceJiraFixture.ts"

const DEPLOYMENTS: readonly JiraDeployment[] = ["cloud", "datacenter"]

/** A search page of `issues` in each deployment's own paging shape, on its last page. */
function lastPage(deployment: JiraDeployment, issues: unknown): Record<string, unknown> {
  if (deployment === "cloud") {
    return { issues, isLast: true }
  }
  return { startAt: 0, maxResults: 1, total: 1, issues }
}

/** Answer every request whose path `matches` with `body`, and let the fake answer the rest. */
function answerWith(jira: FakeJira, matches: (path: string) => boolean, body: unknown): void {
  jira.replyWith((request) => {
    if (matches(request.path)) {
      return jsonReply(body)
    }
  })
}

/** The failure of a listing whose search replies are `page`. */
function listingFailure(jira: FakeJira, page: unknown): Promise<unknown> {
  answerWith(jira, (path) => path.startsWith("/rest/api/2/search"), page)
  return rejectionOf(
    jiraSource(jira.connection, { jql: "project = ABC" }, JIRA_LIMITS).items(),
    "a listing of a malformed page",
  )
}

const ISSUE = { key: "ABC-1", fields: { summary: "One", description: null } }

const MALFORMED_ISSUES: readonly (readonly [string, unknown, string])[] = [
  ["a list for a page", [], "a page as an object"],
  ["issues that are not a list", { issues: {} }, "issues as a list"],
  ["an issue that is not an object", ["ABC-1"], "issues[0] as an object"],
  ["an issue without a key", [{ fields: ISSUE.fields }], "issues[0].key as text"],
  [
    "a key that is not an issue key",
    [{ ...ISSUE, key: "../myself" }],
    "issues[0].key as an issue key such as ABC-123",
  ],
  ["an issue without fields", [{ key: "ABC-1" }], "issues[0].fields as an object"],
  [
    "a summary that is not text",
    [{ key: "ABC-1", fields: { summary: 7 } }],
    "issues[0].fields.summary as text",
  ],
  [
    "a description in the document format",
    [
      {
        key: "ABC-1",
        fields: { summary: "One", description: { type: "doc", version: 1, content: [] } },
      },
    ],
    "issues[0].fields.description as text",
  ],
]

test.each(
  DEPLOYMENTS.flatMap((deployment) =>
    MALFORMED_ISSUES.map(([label, issues, field]) => [deployment, label, issues, field] as const),
  ),
)("%s: a search reply with %s fails naming the field", async (deployment, label, issues, field) => {
  await withFakeJira(jiraOptions(deployment), async (jira) => {
    let page: unknown = lastPage(deployment, issues)
    if (label === "a list for a page") {
      page = issues
    }
    const error = await listingFailure(jira, page)
    expect(errorMessage(error)).toBe(`Jira answered the issue search without ${field}`)
    expect(quotedSecrets(error, [TOKEN, EMAIL])).toEqual([])
  })
})

test("cloud: a nextPageToken that is not text fails naming it", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    const error = await listingFailure(jira, { issues: [ISSUE], nextPageToken: 2 })
    expect(errorMessage(error)).toBe("Jira answered the issue search without nextPageToken as text")
  })
})

test.each([
  ["cloud", "a missing token", { isLast: false }, "nextPageToken as a new page cursor"],
  [
    "cloud",
    "an empty token",
    { nextPageToken: "" },
    `nextPageToken as 1 to ${MAX_PAGE_TOKEN_CHARACTERS} characters`,
  ],
  [
    "cloud",
    "an oversized token",
    { nextPageToken: "a".repeat(MAX_PAGE_TOKEN_CHARACTERS + 1) },
    `nextPageToken as 1 to ${MAX_PAGE_TOKEN_CHARACTERS} characters`,
  ],
  [
    "datacenter",
    "no entries before the end",
    { startAt: 0, total: 1 },
    "issues as a non-empty page before the end",
  ],
] as const)(
  "%s: an incomplete page with %s stops the listing",
  async (deployment, _label, fields, expected) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      const error = await listingFailure(jira, { issues: [], ...fields })
      expect(errorMessage(error)).toBe(`Jira answered the issue search without ${expected}`)
      expect(jira.calls()).toHaveLength(1)
    })
  },
)

test("datacenter: a page without its offset and total fails naming them", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    const error = await listingFailure(jira, { issues: [ISSUE], startAt: 0 })
    expect(errorMessage(error)).toBe(
      "Jira answered the issue search without startAt and total as whole numbers",
    )
  })
})

const MALFORMED_TRANSITIONS: readonly (readonly [string, unknown, string])[] = [
  ["a list for a reply", [], "a reply as an object"],
  ["transitions that are not a list", { transitions: "Done" }, "transitions as a list"],
  ["a transition without an id", { transitions: [{ name: "Done" }] }, "transitions[0].id as text"],
  ["a transition without a name", { transitions: [{ id: "31" }] }, "transitions[0].name as text"],
]

test.each(
  DEPLOYMENTS.flatMap((deployment) =>
    MALFORMED_TRANSITIONS.map(
      ([label, reply, field]) => [deployment, label, reply, field] as const,
    ),
  ),
)(
  "%s: a transitions reply with %s fails naming the field and moves nothing",
  async (deployment, _label, reply, field) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      jira.addIssue({
        key: "ABC-1",
        summary: "One",
        transitions: [{ id: "31", name: "Done", to: "Done" }],
      })
      answerWith(jira, (path) => path.endsWith("/transitions"), reply)
      const item = { key: "ABC-1", title: "One", body: "", url: "u" }
      const error = await rejectionOf(
        jiraSource(jira.connection, { jql: "x", done: "Done" }, JIRA_LIMITS).mark(item, "done"),
        "a mark over a malformed transitions reply",
      )
      expect((error as Error).message).toBe(
        `Jira answered the transitions of ABC-1 without ${field}`,
      )
      expect(jira.requests.filter((request) => request.method === "POST")).toEqual([])
      expect(jira.issue("ABC-1").status).toBe("To Do")
      expect(quotedSecrets(error, [TOKEN, EMAIL])).toEqual([])
    })
  },
)

const MALFORMED_STATUSES: readonly (readonly [unknown, string])[] = [
  [{ key: "ABC-1" }, "fields as an object"],
  [{ key: "ABC-1", fields: { status: "Done" } }, "fields.status as an object"],
  [{ key: "ABC-1", fields: { status: { id: "3" } } }, "fields.status.name as text"],
]

test.each(
  DEPLOYMENTS.flatMap((deployment) =>
    MALFORMED_STATUSES.map(([reply, field]) => [deployment, reply, field] as const),
  ),
)("%s: a status reply %p fails naming %s", async (deployment, reply, field) => {
  await withFakeJira(jiraOptions(deployment), async (jira) => {
    jira.addIssue({ key: "ABC-1", summary: "One" })
    answerWith(jira, (path) => path === "/rest/api/2/issue/ABC-1", reply)
    const item = { key: "ABC-1", title: "One", body: "", url: "u" }
    const error = await rejectionOf(
      jiraSource(jira.connection, { jql: "x", done: "Done" }, JIRA_LIMITS).mark(item, "done"),
      "a mark over a malformed status reply",
    )
    expect((error as Error).message).toBe(`Jira answered the status of ABC-1 without ${field}`)
    expect(jira.issue("ABC-1").status).toBe("To Do")
  })
})

test.each(DEPLOYMENTS)(
  "%s: a named ticket retains every JQL condition and its ordering",
  async (deployment) => {
    await withFakeJira(jiraOptions(deployment), async (jira) => {
      jira.addIssue({ key: ISSUE.key, summary: ISSUE.fields.summary })
      const condition = 'project = ABC OR summary ~ "order by"'
      const source = jiraSource(
        jira.connection,
        { jql: `${condition} ORDER BY updated DESC` },
        JIRA_LIMITS,
      )
      expect((await source.items(undefined, { only: "ABC-1" })).map((item) => item.key)).toEqual([
        "ABC-1",
      ])
      expect(jira.calls()[0]?.query.get("jql")).toBe(
        `(${condition}) AND key = "ABC-1" ORDER BY updated DESC`,
      )
      expect(await source.items(undefined, { only: "ABC-2" })).toEqual([])
    })
  },
)

const ENCODED_SAMPLE_LENGTH = 1000

test.each(DEPLOYMENTS)("%s: a short JQL with a long URL encoding uses POST", async (deployment) => {
  await withFakeJira(jiraOptions(deployment), async (jira) => {
    const jql = `summary ~ "${"猫".repeat(ENCODED_SAMPLE_LENGTH)}"`
    const ordered = `${jql} ${OLDEST_FIRST}`
    expect(ordered.length).toBeLessThan(MAX_GET_QUERY_LENGTH)
    await jiraSource(jira.connection, { jql }, JIRA_LIMITS).items()
    expect(jira.calls()[0]?.method).toBe("POST")
    expect(jira.queries).toEqual([ordered])
  })
})

test("cloud: an oversized encoded cursor switches the next page to POST without losing its place", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    const nextPageToken = "+".repeat(ENCODED_SAMPLE_LENGTH)
    jira.replyWith((request) => {
      if (request.path === "/rest/api/2/search/jql") {
        if (request.query.has("nextPageToken") || request.method === "POST") {
          return jsonReply(lastPage("cloud", []))
        }
        return jsonReply({ issues: [ISSUE], nextPageToken })
      }
    })
    await jiraSource(jira.connection, { jql: "project = ABC" }, JIRA_LIMITS).items()
    expect(jira.calls().map(({ method }) => method)).toEqual(["GET", "POST"])
    expect(jira.calls()[1]?.body).toMatchObject({ nextPageToken })
  })
})
