/**
 * A loopback Jira for tests: one `Bun.serve` on 127.0.0.1 holding issues in memory, for the Jira work
 * source's own tests and for end-to-end tests of continuous mode.
 *
 *     const jira = await fakeJira({ deployment: "cloud", email: "dev@example.test", token: "test-token" })
 *     try {
 *       jira.addIssue({ key: "ABC-1", summary: "Fix it", transitions: [{ id: "21", name: "Start", to: "In Progress" }] })
 *       const source = jiraSource(jira.connection, { jql: "project = ABC", started: "Start" })
 *       await source.items()
 *       jira.issue("ABC-1").status   // what a mark moved it to; .comments holds what was posted
 *       jira.requests                // every request: method, path, query, body, headers
 *     } finally {
 *       await jira.stop()
 *     }
 *
 * `withFakeJira(options, async (jira) => ...)` does the same and stops the fake afterwards.
 *
 * It serves, under `/rest/api/2`, what the adapter calls for the deployment it was started as: Cloud's
 * enhanced search `GET /search/jql` paged by `nextPageToken` (its retired `GET /search` answers 410) and
 * its parse operation `POST /jql/parse`, which accepts every query but those `refuseQuery` named, Data
 * Center's `GET /search` paged by `startAt` and `total`, and on both `GET /issue/{key}?fields=status`, `GET`
 * and `POST /issue/{key}/transitions` and `POST /issue/{key}/comment`. A request without the deployment's
 * credential (Cloud: basic with the email and token; Data Center: bearer token) is answered 401 and a
 * missing issue 404, both with Jira's `errorMessages`. It does not interpret JQL: it records each query in
 * `queries` and lists every issue in the order the test added it, `pageSize` at most per page. State changes
 * between calls through `addIssue`, `setStatus` and `setTransitions`; `replyWith` answers requests the
 * test's own way, for a malformed reply.
 */
import type { JiraConnection } from "../src/jiraApi.ts"
import { basicAuthorization, bearerAuthorization } from "../src/serviceToken.ts"
import type { JiraDeployment } from "../src/types.ts"
import {
  type FakeJiraIssue,
  type FakeJiraRequest,
  type FakeJiraState,
  type FakeJiraTransition,
  fakeJiraReply,
  jiraError,
  PARSE_PATH,
} from "./fakeJiraRoutes.ts"
import { NOT_FOUND, UNAUTHORIZED } from "./httpServer.ts"

/** An issue as a test adds it; `status` defaults to "To Do" and `created` to the time it was added. */
interface FakeJiraIssueInput {
  readonly key: string
  readonly summary: string
  readonly description?: string | null
  readonly status?: string
  readonly created?: string
  readonly transitions?: readonly FakeJiraTransition[]
}

interface FakeJiraOptions {
  readonly deployment: JiraDeployment
  /** The account email a Cloud request must pair with the token. */
  readonly email?: string
  readonly token: string
  /** Most issues on one page, below the requested `maxResults` when smaller, so paging is exercised. */
  readonly pageSize?: number
  /** The path the site is served under, as many a Jira Data Center is (`/jira`); default none. */
  readonly contextPath?: string
}

/** A reply the test gives in the fake's place, or undefined to let the fake answer. */
type FakeJiraOverride = (request: FakeJiraRequest) => Response | undefined

interface FakeJira {
  /** The site's address: `http://127.0.0.1:<port>` and its context path, no trailing slash. */
  readonly url: string
  readonly deployment: JiraDeployment
  /** The connection the Jira work source reaches this fake with, its credential included. */
  readonly connection: JiraConnection
  /** Every request received, in order, unauthorized ones included. */
  readonly requests: readonly FakeJiraRequest[]
  /** The requests received other than Cloud's check of a query, in order. */
  readonly calls: () => readonly FakeJiraRequest[]
  /** Every JQL query a search received, in order. */
  readonly queries: readonly string[]
  /** Every JQL query Cloud's parse operation was asked about, in order. */
  readonly parsed: readonly string[]
  /** Have Cloud's parse operation answer `errors` for every query that holds `text`. */
  readonly refuseQuery: (text: string, ...errors: string[]) => void
  /** The issue with `key` as it stands; throws when there is none. */
  readonly issue: (key: string) => FakeJiraIssue
  readonly addIssue: (input: FakeJiraIssueInput) => FakeJiraIssue
  readonly setStatus: (key: string, status: string) => void
  readonly setTransitions: (key: string, transitions: readonly FakeJiraTransition[]) => void
  /** Answer authorized requests through `override` first; undefined restores the fake's own answers. */
  readonly replyWith: (override: FakeJiraOverride | undefined) => void
  readonly stop: () => Promise<void>
}

const UNAUTHENTICATED =
  "You are not authenticated. Authentication required to perform this operation."

function expectedAuthorization(options: FakeJiraOptions): string {
  if (options.deployment === "datacenter") {
    return bearerAuthorization(options.token)
  }
  return basicAuthorization(options.email ?? "", options.token)
}

/** The request as the fake's routes read it: its path without the site's context path. */
async function receivedRequest(request: Request, contextPath: string): Promise<FakeJiraRequest> {
  const url = new URL(request.url)
  const text = await request.text()
  let body: unknown
  if (text !== "") {
    body = JSON.parse(text)
  }
  let path = url.pathname
  if (path.startsWith(`${contextPath}/`)) {
    path = path.slice(contextPath.length)
  }
  return {
    method: request.method,
    path,
    query: url.searchParams,
    body,
    headers: new Headers(request.headers),
  }
}

function heldIssue(state: FakeJiraState, key: string): FakeJiraIssue {
  const held = state.issues.find((candidate) => candidate.key === key)
  if (held === undefined) {
    throw new Error(`the fake Jira holds no issue ${key}`)
  }
  return held
}

function addedIssue(input: FakeJiraIssueInput): FakeJiraIssue {
  return {
    key: input.key,
    summary: input.summary,
    description: input.description ?? null,
    status: input.status ?? "To Do",
    created: input.created ?? new Date().toISOString(),
    comments: [],
    transitions: input.transitions ?? [],
  }
}

/** Start a fake Jira of `options.deployment` on a free loopback port; stop it with `stop`. */
function fakeJira(options: FakeJiraOptions): Promise<FakeJira> {
  const state: FakeJiraState = {
    deployment: options.deployment,
    pageSize: options.pageSize,
    issues: [],
    queries: [],
    parsed: [],
    queryFaults: [],
  }
  const requests: FakeJiraRequest[] = []
  const authorization = expectedAuthorization(options)
  const contextPath = options.contextPath ?? ""
  let override: FakeJiraOverride | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (raw) => {
      // The body is read here, before any reply, so it is recorded whole whatever the answer.
      const request = await receivedRequest(raw, contextPath)
      requests.push(request)
      if (!new URL(raw.url).pathname.startsWith(`${contextPath}/`)) {
        return jiraError(`the fake Jira serves nothing outside ${contextPath}`, NOT_FOUND)
      }
      if (request.headers.get("authorization") !== authorization) {
        return jiraError(UNAUTHENTICATED, UNAUTHORIZED)
      }
      return override?.(request) ?? fakeJiraReply(state, request)
    },
  })
  const url = `http://127.0.0.1:${server.port}${contextPath}`
  return Promise.resolve({
    url,
    deployment: options.deployment,
    connection: {
      site: url,
      deployment: options.deployment,
      email: options.email,
      token: options.token,
    },
    requests,
    calls: () => requests.filter((request) => request.path !== PARSE_PATH),
    queries: state.queries,
    parsed: state.parsed,
    refuseQuery: (text, ...errors) => {
      state.queryFaults.push({ text, errors })
    },
    issue: (key) => heldIssue(state, key),
    addIssue: (input) => {
      const added = addedIssue(input)
      state.issues.push(added)
      return added
    },
    setStatus: (key, status) => {
      heldIssue(state, key).status = status
    },
    setTransitions: (key, transitions) => {
      heldIssue(state, key).transitions = transitions
    },
    replyWith: (next) => {
      override = next
    },
    stop: () => server.stop(true),
  })
}

/** Run `body` against a fake Jira started with `options`, and stop it afterwards. */
async function withFakeJira<T>(
  options: FakeJiraOptions,
  body: (jira: FakeJira) => Promise<T>,
): Promise<T> {
  const jira = await fakeJira(options)
  try {
    return await body(jira)
  } finally {
    await jira.stop()
  }
}

export type { FakeJira, FakeJiraIssueInput, FakeJiraOptions, FakeJiraOverride }
export { fakeJira, withFakeJira }
