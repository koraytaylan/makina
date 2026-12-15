/**
 * The issues a JQL query selects, read page by page. Jira Cloud serves only the enhanced search
 * (`GET /rest/api/2/search/jql`, paged by `nextPageToken`): the offset-paged `/rest/api/2/search` was
 * removed from Cloud in 2025. The enhanced search does not refuse a query that names an unknown field or
 * value, so on Cloud the query is checked first (`jiraQuery.ts`). Jira Data Center serves the
 * offset-paged `/rest/api/2/search` (`startAt`, `total`), which refuses such a query itself, and has no
 * enhanced search.
 */
import { excerpt } from "./excerpt.ts"
import {
  MAX_SERVICE_PAGES,
  type ServiceReply,
  type ServiceRequest,
  servicePages,
  serviceRequest,
} from "./httpClient.ts"
import {
  apiUrl,
  isIssueKey,
  issueKey,
  type JiraContext,
  jiraRequest,
  listOf,
  recordOf,
  replyFailure,
  textOf,
} from "./jiraApi.ts"
import { requireAcceptedQuery } from "./jiraQuery.ts"
import { isNonNegativeSafeInteger } from "./record.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import type { WorkItem } from "./workSource.ts"

/** Issues asked for per page: the default page size of both searches, which each deployment serves whole. */
const SEARCH_PAGE_SIZE = 50
/** Cap on an issue's description as an item's body. */
const MAX_JIRA_BODY_CHARACTERS = 20_000
/** The only fields the listing reads; the key comes with every issue. */
const SEARCH_FIELDS = "summary,description"
/** The ordering a query without its own gets, so the oldest issue comes first. */
const OLDEST_FIRST = "ORDER BY created ASC"

const SEARCH_OPERATION = "the issue search"
const CLOUD_SEARCH_PATH = "/search/jql"
const DATACENTER_SEARCH_PATH = "/search"
/** Longest JQL sent in a GET query string before switching to POST to avoid HTTP 414 URI Too Long. */
const MAX_GET_JQL_LENGTH = 1500
const SEARCH_FIELD_LIST = SEARCH_FIELDS.split(",")

/** An `ORDER BY` clause, its words in any case and separated by any whitespace. */
const ORDER_BY_CLAUSE = /\border\s+by\b/iu
/** A JQL string in double or single quotes, a backslash escaping the next character. */
const QUOTED_STRING = /"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?/gsu

/** Restrict the whole predicate, including every OR branch, before any ordering outside quotes. */
function orderedQuery(jql: string, only: string | undefined): string {
  const masked = jql.replace(QUOTED_STRING, (quoted) => " ".repeat(quoted.length))
  const order = masked.search(ORDER_BY_CLAUSE)
  let predicate = jql.trim()
  let ordering = OLDEST_FIRST
  if (order >= 0) {
    if (only === undefined) {
      return jql
    }
    predicate = jql.slice(0, order).trim()
    ordering = jql.slice(order)
  }
  if (only !== undefined) {
    const restriction = `key = "${issueKey(only)}"`
    if (predicate === "") {
      return `${restriction} ${ordering}`
    }
    predicate = `(${predicate}) AND ${restriction}`
  }
  return `${predicate} ${ordering}`
}

/** The page after `reply` on Cloud: its `nextPageToken`, absent on the last page. */
function cloudNextPage(reply: ServiceReply, request: ServiceRequest): ServiceRequest | undefined {
  const page = recordOf(reply.body, SEARCH_OPERATION, "a page")
  const token = page.nextPageToken
  if (token === undefined || token === null) {
    return undefined
  }
  const url = new URL(request.url)
  url.searchParams.set("nextPageToken", textOf(token, SEARCH_OPERATION, "nextPageToken"))
  return { ...request, url: url.href }
}

/** The page after `reply` on Data Center: the next offset, until `startAt` plus the page reaches `total`. */
function datacenterNextPage(
  reply: ServiceReply,
  request: ServiceRequest,
): ServiceRequest | undefined {
  const page = recordOf(reply.body, SEARCH_OPERATION, "a page")
  const { startAt, total } = page
  if (!(isNonNegativeSafeInteger(startAt) && isNonNegativeSafeInteger(total))) {
    throw replyFailure(SEARCH_OPERATION, "startAt and total", "whole numbers")
  }
  const read = listOf(page.issues, SEARCH_OPERATION, "issues").length
  const next = startAt + read
  if (read === 0 || next >= total) {
    return undefined
  }
  const url = new URL(request.url)
  url.searchParams.set("startAt", String(next))
  return { ...request, url: url.href }
}

/** The description as a body: empty when absent or null, cut to MAX_JIRA_BODY_CHARACTERS. */
function issueBody(description: unknown, field: string): string {
  if (description === undefined || description === null) {
    return ""
  }
  return excerpt(textOf(description, SEARCH_OPERATION, field), MAX_JIRA_BODY_CHARACTERS)
}

/** The work item one listed issue is, or the failure naming the field it lacks. */
function issueItem(site: string, value: unknown, index: number): WorkItem {
  const at = `issues[${index}]`
  const issue = recordOf(value, SEARCH_OPERATION, at)
  const key = textOf(issue.key, SEARCH_OPERATION, `${at}.key`)
  if (!isIssueKey(key)) {
    throw replyFailure(SEARCH_OPERATION, `${at}.key`, "an issue key such as ABC-123")
  }
  const fields = recordOf(issue.fields, SEARCH_OPERATION, `${at}.fields`)
  return {
    key,
    title: textOf(fields.summary, SEARCH_OPERATION, `${at}.fields.summary`),
    body: issueBody(fields.description, `${at}.fields.description`),
    url: `${site}/browse/${key}`,
  }
}

/** The first request of the search for `jql` on the context's deployment. */
function firstSearchRequest(
  context: JiraContext,
  ordered: string,
  signal: AbortSignal | undefined,
): ServiceRequest {
  const query = {
    jql: ordered,
    fields: SEARCH_FIELDS,
    maxResults: String(SEARCH_PAGE_SIZE),
  }
  if (context.deployment === "cloud") {
    return jiraRequest(context, "GET", apiUrl(context, CLOUD_SEARCH_PATH, query), signal)
  }
  const offset = { ...query, startAt: "0" }
  return jiraRequest(context, "GET", apiUrl(context, DATACENTER_SEARCH_PATH, offset), signal)
}

/** First page body for a POST search when JQL exceeds {@link MAX_GET_JQL_LENGTH}. */
function firstPostBody(
  deployment: JiraContext["deployment"],
  ordered: string,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    jql: ordered,
    fields: SEARCH_FIELD_LIST,
    maxResults: SEARCH_PAGE_SIZE,
  }
  if (deployment === "datacenter") {
    base.startAt = 0
  }
  return base
}

/** Next page token/offset body update for POST searches, or undefined on the last page. */
function nextPostBody(
  deployment: JiraContext["deployment"],
  reply: ServiceReply,
  currentBody: Record<string, unknown>,
  seenCursors: Set<string>,
): Record<string, unknown> | undefined {
  const page = recordOf(reply.body, SEARCH_OPERATION, "a page")
  if (deployment === "cloud") {
    const token = page.nextPageToken
    if (token === undefined || token === null) {
      return undefined
    }
    const nextToken = textOf(token, SEARCH_OPERATION, "nextPageToken")
    if (seenCursors.has(nextToken)) {
      throw replyFailure(SEARCH_OPERATION, "nextPageToken", "a new page cursor")
    }
    seenCursors.add(nextToken)
    return { ...currentBody, nextPageToken: nextToken }
  }
  const { startAt, total } = page
  if (!(isNonNegativeSafeInteger(startAt) && isNonNegativeSafeInteger(total))) {
    throw replyFailure(SEARCH_OPERATION, "startAt and total", "whole numbers")
  }
  const read = listOf(page.issues, SEARCH_OPERATION, "issues").length
  const next = startAt + read
  if (read === 0 || next >= total) {
    return undefined
  }
  const cursor = String(next)
  if (seenCursors.has(cursor)) {
    throw replyFailure(SEARCH_OPERATION, "startAt", "a new page offset")
  }
  seenCursors.add(cursor)
  return { ...currentBody, startAt: next }
}

/** Runs a paged POST search for long JQL strings without overflowing URL length limits. */
function postSearchPages(
  context: JiraContext,
  ordered: string,
  signal: AbortSignal | undefined,
): Promise<readonly ServiceReply[]> {
  let path = DATACENTER_SEARCH_PATH
  if (context.deployment === "cloud") {
    path = CLOUD_SEARCH_PATH
  }
  const base = { ...jiraRequest(context, "POST", apiUrl(context, path), signal), idempotent: true }
  let body = firstPostBody(context.deployment, ordered)
  const seenCursors = new Set<string>()
  if (context.deployment === "datacenter") {
    seenCursors.add("0")
  }
  const pages: ServiceReply[] = []
  return repeatSequentially(async () => {
    const reply = await serviceRequest({ ...base, body }, context.limits)
    pages.push(reply)
    const following = nextPostBody(context.deployment, reply, body, seenCursors)
    if (following === undefined || pages.length >= MAX_SERVICE_PAGES) {
      return pages
    }
    body = following
    return REPEAT
  })
}

/**
 * The issues `jql` selects, in the order Jira returns them, as work items. A listing past the client's
 * page cap ends there; the rest is read on a later look.
 * @throws {Error} On Jira Cloud, when Jira does not accept the query: its search would answer that
 *   query with no issue instead of a failure.
 */
async function searchIssues(
  context: JiraContext,
  jql: string,
  signal: AbortSignal | undefined,
  only?: string,
): Promise<readonly WorkItem[]> {
  const ordered = orderedQuery(jql, only)
  let next = datacenterNextPage
  if (context.deployment === "cloud") {
    await requireAcceptedQuery(context, ordered, signal)
    next = cloudNextPage
  }
  let pages: readonly ServiceReply[]
  if (ordered.length > MAX_GET_JQL_LENGTH) {
    pages = await postSearchPages(context, ordered, signal)
  } else {
    ;({ pages } = await servicePages(
      firstSearchRequest(context, ordered, signal),
      next,
      context.limits,
    ))
  }
  const issues = pages.flatMap((page) => {
    const body = recordOf(page.body, SEARCH_OPERATION, "a page")
    return listOf(body.issues, SEARCH_OPERATION, "issues")
  })
  const items = issues.map((issue, index) => issueItem(context.site, issue, index))
  if (only === undefined) {
    return items
  }
  return items.filter((item) => item.key === only)
}

export {
  MAX_GET_JQL_LENGTH,
  MAX_JIRA_BODY_CHARACTERS,
  OLDEST_FIRST,
  SEARCH_PAGE_SIZE,
  searchIssues,
}
