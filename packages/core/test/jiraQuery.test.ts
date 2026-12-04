/** Jira Cloud's check of the source's query before it is searched; Data Center's search checks its own. */
import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { MAX_ACCEPTED_QUERIES } from "../src/jiraQuery.ts"
import { OLDEST_FIRST } from "../src/jiraSearch.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { jiraSource } from "../src/sourceJira.ts"
import { type FakeJira, withFakeJira } from "./fakeJira.ts"
import { FORBIDDEN, jsonReply, rejectionOf } from "./httpServer.ts"
import { EMAIL, JIRA_LIMITS, jiraOptions, quotedSecrets, TOKEN } from "./sourceJiraFixture.ts"

const PARSE_PATH = "/rest/api/2/jql/parse"
const UNKNOWN_FIELD = "Field 'projekt' does not exist or you do not have permission to view it."
const UNKNOWN_STATUS = "The value 'Todo' does not exist for the field 'status'."
/** The listings of the memory test whose query Jira accepted, each of which searched. */
const SEARCHED_LISTINGS = 3

function listed(jira: FakeJira, jql: string): ReturnType<ReturnType<typeof jiraSource>["items"]> {
  return jiraSource(jira.connection, { jql }, JIRA_LIMITS).items()
}

/** The requests the fake received, as their method and path. */
function requestLines(jira: FakeJira): string[] {
  return jira.requests.map((request) => `${request.method} ${request.path}`)
}

test("cloud: the query is checked strictly, as it is sent, before the first search", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    jira.addIssue({ key: "ABC-1", summary: "One" })
    expect(await listed(jira, "project = ABC")).toHaveLength(1)
    expect(requestLines(jira)).toEqual([`POST ${PARSE_PATH}`, "GET /rest/api/2/search/jql"])
    const [check] = jira.requests
    expect(check?.query.get("validation")).toBe("strict")
    expect(check?.body).toEqual({ queries: [`project = ABC ${OLDEST_FIRST}`] })
    expect(jira.parsed).toEqual(jira.queries)
  })
})

test("cloud: a query Jira does not accept fails with Jira's own messages and is never searched", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    jira.addIssue({ key: "ABC-1", summary: "One" })
    jira.refuseQuery("projekt", UNKNOWN_FIELD, UNKNOWN_STATUS)
    const error = await rejectionOf(listed(jira, "projekt = ABC AND status = Todo"), "a listing")
    expect(errorMessage(error)).toBe(
      `Jira does not accept the query in source.jql: ${UNKNOWN_FIELD} ${UNKNOWN_STATUS}`,
    )
    expect(jira.queries).toEqual([])
    expect(quotedSecrets(error, [TOKEN, EMAIL])).toEqual([])
  })
})

test("cloud: an accepted query is checked once, a refused one on every look, and each query on its own", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    jira.refuseQuery("projekt", UNKNOWN_FIELD)
    await rejectionOf(listed(jira, "projekt = ABC"), "a first listing")
    await rejectionOf(listed(jira, "projekt = ABC"), "a second listing")
    await listed(jira, "project = ABC")
    await listed(jira, "project = ABC")
    await listed(jira, "project = DEF")
    expect(jira.parsed).toEqual([
      `projekt = ABC ${OLDEST_FIRST}`,
      `projekt = ABC ${OLDEST_FIRST}`,
      `project = ABC ${OLDEST_FIRST}`,
      `project = DEF ${OLDEST_FIRST}`,
    ])
    expect(jira.queries).toHaveLength(SEARCHED_LISTINGS)
  })
})

test("cloud: the memory of accepted queries starts again at its bound instead of growing", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    const projects = Array.from({ length: MAX_ACCEPTED_QUERIES + 1 }, (_unused, index) => index)
    await forEachSequentially(projects, async (index) => {
      await listed(jira, `project = P${index}`)
    })
    await listed(jira, `project = P${MAX_ACCEPTED_QUERIES}`)
    await listed(jira, "project = P0")
    expect(jira.parsed).toHaveLength(MAX_ACCEPTED_QUERIES + 2)
    expect(jira.parsed.at(-1)).toBe(`project = P0 ${OLDEST_FIRST}`)
  })
})

test("cloud: another account's acceptance of a query is not this account's", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    await listed(jira, "project = ABC")
    const other = { ...jira.connection, token: "another-token" }
    const error = await rejectionOf(
      jiraSource(other, { jql: "project = ABC" }, JIRA_LIMITS).items(),
      "a listing with another credential",
    )
    expect(error).toBeInstanceOf(HttpRequestError)
    expect(requestLines(jira)).toEqual([
      `POST ${PARSE_PATH}`,
      "GET /rest/api/2/search/jql",
      `POST ${PARSE_PATH}`,
    ])
  })
})

test("cloud: a check Jira refuses to make fails the listing, which never searches unchecked", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    jira.replyWith((request) => {
      if (request.path === PARSE_PATH) {
        return jsonReply({ errorMessages: ["Forbidden"], errors: {} }, FORBIDDEN)
      }
    })
    const error = await rejectionOf(listed(jira, "project = ABC"), "a listing")
    expect(error).toBeInstanceOf(HttpRequestError)
    expect((error as HttpRequestError).status).toBe(FORBIDDEN)
    expect(jira.queries).toEqual([])
  })
})

test.each([
  ["a list for a reply", [], "a reply as an object"],
  ["no queries", {}, "queries as a list"],
  ["an empty list of queries", { queries: [] }, "queries[0] as an object"],
  ["errors that are not a list", { queries: [{ errors: "bad" }] }, "queries[0].errors as a list"],
  ["an error that is not text", { queries: [{ errors: [true] }] }, "queries[0].errors[0] as text"],
])("cloud: a check answered with %s fails closed", async (_name, reply, field) => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    jira.replyWith((request) => {
      if (request.path === PARSE_PATH) {
        return jsonReply(reply)
      }
    })
    const error = await rejectionOf(listed(jira, "project = ABC"), "a listing")
    expect(errorMessage(error)).toBe(`Jira answered the check of the query without ${field}`)
    expect(jira.queries).toEqual([])
  })
})

test("cloud: a reply whose errors are null is an accepted query", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    jira.replyWith((request) => {
      if (request.path === PARSE_PATH) {
        return jsonReply({ queries: [{ query: "q", errors: null }] })
      }
    })
    expect(await listed(jira, "project = ABC")).toEqual([])
    expect(jira.queries).toHaveLength(1)
  })
})

test("datacenter: the search checks its own query, so no check is sent", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    jira.refuseQuery("projekt", UNKNOWN_FIELD)
    expect(await listed(jira, "projekt = ABC")).toEqual([])
    expect(requestLines(jira)).toEqual(["GET /rest/api/2/search"])
  })
})
