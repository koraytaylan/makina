/**
 * What the fake Jira (`fakeJira.ts`) holds and how it answers: its issues in memory and the endpoints
 * of the REST API version 2 the Jira work source calls, for the deployment it was started as.
 */
import type { JiraDeployment } from "../src/types.ts"
import { BAD_REQUEST, CREATED, jsonReply, NO_CONTENT, NOT_FOUND } from "./httpServer.ts"

/** Gone: Jira Cloud's answer to its retired offset-paged search. */
const GONE = 410
/** Issues per page when neither the request nor the test names fewer: Jira's own default. */
const DEFAULT_PAGE_SIZE = 50
const API_ROOT = "/rest/api/2"
/** Jira Cloud's parse operation, which the source asks before it searches a query. */
const PARSE_PATH = `${API_ROOT}/jql/parse`
const ISSUE_PATH = /^\/rest\/api\/2\/issue\/(?<key>[^/]+)(?<rest>\/transitions|\/comment)?$/u
/** The `nextPageToken` the fake issues: this prefix, then the offset of the page it names. */
const PAGE_TOKEN_PREFIX = "page-"

/** One transition an issue offers: performing it moves the issue to status `to`, or fails with `refusal`. */
interface FakeJiraTransition {
  readonly id: string
  readonly name: string
  readonly to: string
  /** Jira's message when the transition needs fields makina does not send: it then answers 400. */
  readonly refusal?: string
}

/** An issue as the fake holds it now; a test reads it to see what the adapter changed. */
interface FakeJiraIssue {
  readonly key: string
  readonly summary: string
  readonly description: string | null
  status: string
  readonly created: string
  /** The body of every comment posted, in order. */
  readonly comments: string[]
  transitions: readonly FakeJiraTransition[]
}

/** One request the fake received. */
interface FakeJiraRequest {
  readonly method: string
  readonly path: string
  readonly query: URLSearchParams
  /** The parsed JSON body, or undefined when it had none. */
  readonly body: unknown
  readonly headers: Headers
}

/** Text a query holds and what Jira Cloud's parse operation says is wrong with a query that holds it. */
interface FakeJiraQueryFault {
  readonly text: string
  readonly errors: readonly string[]
}

/** What one fake holds: its deployment, its page size, its issues in the order added and the queries sent. */
interface FakeJiraState {
  readonly deployment: JiraDeployment
  readonly pageSize: number | undefined
  readonly issues: FakeJiraIssue[]
  readonly queries: string[]
  /** Every query the parse operation was asked about, in order. */
  readonly parsed: string[]
  readonly queryFaults: FakeJiraQueryFault[]
}

/** A reply in Jira's error shape. */
function jiraError(message: string, status: number): Response {
  return jsonReply({ errorMessages: [message], errors: {} }, status)
}

function issueFields(issue: FakeJiraIssue, fields: string | null): Record<string, unknown> {
  const all: Record<string, unknown> = {
    summary: issue.summary,
    description: issue.description,
    status: { name: issue.status },
    created: issue.created,
  }
  const wanted = (fields ?? "").split(",").map((field) => field.trim())
  return Object.fromEntries(Object.entries(all).filter(([field]) => wanted.includes(field)))
}

function searchParam(request: FakeJiraRequest, name: string): unknown {
  if (request.method === "POST" && request.body !== null && typeof request.body === "object") {
    return (request.body as Record<string, unknown>)[name]
  }
  return request.query.get(name) ?? undefined
}

function listedIssues(state: FakeJiraState, request: FakeJiraRequest, start: number): unknown[] {
  const requested = Number(searchParam(request, "maxResults") ?? DEFAULT_PAGE_SIZE)
  const size = Math.min(requested, state.pageSize ?? DEFAULT_PAGE_SIZE)
  state.queries.push(String(searchParam(request, "jql") ?? ""))
  const rawFields = searchParam(request, "fields")
  let fieldsText: string | null = null
  if (Array.isArray(rawFields)) {
    fieldsText = rawFields.join(",")
  } else if (typeof rawFields === "string") {
    fieldsText = rawFields
  }
  return state.issues.slice(start, start + size).map((issue) => ({
    id: issue.key,
    key: issue.key,
    fields: issueFields(issue, fieldsText),
  }))
}

function cloudSearch(state: FakeJiraState, request: FakeJiraRequest): Response {
  const token = String(searchParam(request, "nextPageToken") ?? `${PAGE_TOKEN_PREFIX}0`)
  const start = Number(token.slice(PAGE_TOKEN_PREFIX.length))
  const issues = listedIssues(state, request, start)
  const next = start + issues.length
  if (next >= state.issues.length) {
    return jsonReply({ issues, isLast: true })
  }
  return jsonReply({ issues, isLast: false, nextPageToken: `${PAGE_TOKEN_PREFIX}${next}` })
}

function datacenterSearch(state: FakeJiraState, request: FakeJiraRequest): Response {
  const startAt = Number(searchParam(request, "startAt") ?? "0")
  const issues = listedIssues(state, request, startAt)
  return jsonReply({ startAt, maxResults: issues.length, total: state.issues.length, issues })
}

/** Cloud's parse operation: each query with its `structure`, or with the `errors` of the fault it holds. */
function parseQueries(state: FakeJiraState, request: FakeJiraRequest): Response {
  const queries = (request.body as { queries?: unknown } | undefined)?.queries
  if (!Array.isArray(queries) || request.query.get("validation") !== "strict") {
    return jiraError("The parse operation needs queries and validation=strict.", BAD_REQUEST)
  }
  return jsonReply({
    queries: queries.map((query) => {
      const text = String(query)
      state.parsed.push(text)
      const fault = state.queryFaults.find((candidate) => text.includes(candidate.text))
      if (fault === undefined) {
        return { query: text, structure: {} }
      }
      return { query: text, errors: fault.errors }
    }),
  })
}

function performTransition(issue: FakeJiraIssue, body: unknown): Response {
  const id = (body as { transition?: { id?: unknown } } | undefined)?.transition?.id
  const transition = issue.transitions.find((offered) => offered.id === id)
  if (transition === undefined) {
    return jiraError(`Transition id '${String(id)}' is not valid for this issue.`, BAD_REQUEST)
  }
  if (transition.refusal !== undefined) {
    return jiraError(transition.refusal, BAD_REQUEST)
  }
  issue.status = transition.to
  return new Response(null, { status: NO_CONTENT })
}

function addComment(issue: FakeJiraIssue, body: unknown): Response {
  const text = (body as { body?: unknown } | undefined)?.body
  if (typeof text !== "string") {
    return jiraError("Comment body can not be empty!", BAD_REQUEST)
  }
  issue.comments.push(text)
  return jsonReply({ id: String(issue.comments.length), body: text }, CREATED)
}

function issueRoute(
  state: FakeJiraState,
  request: FakeJiraRequest,
  key: string,
  rest: string,
): Response {
  const issue = state.issues.find((held) => held.key === key)
  if (issue === undefined) {
    return jiraError("Issue does not exist or you do not have permission to see it.", NOT_FOUND)
  }
  const operation = `${request.method} ${rest}`
  if (operation === "GET ") {
    const fields = issueFields(issue, request.query.get("fields"))
    return jsonReply({ id: issue.key, key: issue.key, fields })
  }
  if (operation === "GET /transitions") {
    const transitions = issue.transitions.map(({ id, name, to }) => ({
      id,
      name,
      to: { name: to },
    }))
    return jsonReply({ transitions })
  }
  if (operation === "POST /transitions") {
    return performTransition(issue, request.body)
  }
  if (operation === "POST /comment") {
    return addComment(issue, request.body)
  }
  return jiraError(`the fake Jira serves no ${request.method} ${request.path}`, NOT_FOUND)
}

/** The fake's answer to an authorized `request`. */
function fakeJiraReply(state: FakeJiraState, request: FakeJiraRequest): Response {
  const cloud = state.deployment === "cloud"
  if (
    (request.method === "GET" || request.method === "POST") &&
    request.path === `${API_ROOT}/search/jql` &&
    cloud
  ) {
    return cloudSearch(state, request)
  }
  if (request.method === "POST" && request.path === PARSE_PATH && cloud) {
    return parseQueries(state, request)
  }
  if (
    (request.method === "GET" || request.method === "POST") &&
    request.path === `${API_ROOT}/search`
  ) {
    if (cloud) {
      return jiraError("The requested API has been removed. Please migrate to /search/jql", GONE)
    }
    return datacenterSearch(state, request)
  }
  const matched = ISSUE_PATH.exec(request.path)?.groups
  if (matched?.key !== undefined) {
    return issueRoute(state, request, decodeURIComponent(matched.key), matched.rest ?? "")
  }
  return jiraError(`the fake Jira serves no ${request.method} ${request.path}`, NOT_FOUND)
}

export type { FakeJiraIssue, FakeJiraRequest, FakeJiraState, FakeJiraTransition }
export { fakeJiraReply, jiraError, PARSE_PATH }
