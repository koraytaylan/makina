/**
 * The issues a JQL query selects, read page by page. Jira Cloud serves only the enhanced search
 * (`GET or POST /rest/api/2/search/jql`, paged by `nextPageToken`): the offset-paged `/rest/api/2/search` was
 * removed from Cloud in 2025. The enhanced search does not refuse a query that names an unknown field or
 * value, so on Cloud the query is checked first (`jiraQuery.ts`). Jira Data Center serves the
 * offset-paged `/rest/api/2/search` (`startAt`, `total`), which refuses such a query itself, and has no
 * enhanced search.
 */
import { MAX_SERVICE_PAGES } from "./httpClient.ts"
import {
  isIssueKey,
  issueKey,
  type JiraContext,
  jiraCall,
  listOf,
  recordOf,
  replyFailure,
  textOf,
} from "./jiraApi.ts"
import { requireAcceptedQuery } from "./jiraQuery.ts"
import { isNonNegativeSafeInteger } from "./record.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import {
  isPageToken,
  MAX_PAGE_TOKEN_CHARACTERS,
  type WorkItem,
  type WorkItemsOptions,
  workItemBody,
} from "./workSource.ts"

/** Issues asked for per page: the default page size of both searches, which each deployment serves whole. */
const SEARCH_PAGE_SIZE = 50
/** The only fields the listing reads; the key comes with every issue. */
const SEARCH_FIELDS = "summary,description"
/** The ordering a query without its own gets, so the oldest issue comes first. */
const OLDEST_FIRST = "ORDER BY created ASC"

const SEARCH_OPERATION = "the issue search"
const CLOUD_SEARCH_PATH = "/search/jql"
const DATACENTER_SEARCH_PATH = "/search"
/** Maximum encoded query length for GET, including fields and pagination, to avoid HTTP 414. */
const MAX_GET_QUERY_LENGTH = 1500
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

/** The description as a body: empty when absent or null. */
function issueBody(description: unknown, field: string): string {
  if (description === undefined || description === null) {
    return ""
  }
  return textOf(description, SEARCH_OPERATION, field)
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
    ...workItemBody(issueBody(fields.description, `${at}.fields.description`)),
    url: `${site}/browse/${key}`,
  }
}

/** Use the same cursor for short GET queries and long, read-only POST searches. */
function searchPage(
  context: JiraContext,
  jql: string,
  cursor: string | number | undefined,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  let path = CLOUD_SEARCH_PATH
  const position: Record<string, string | number> = {}
  if (context.deployment === "datacenter") {
    path = DATACENTER_SEARCH_PATH
    position.startAt = cursor ?? 0
  } else if (cursor !== undefined) {
    position.nextPageToken = cursor
  }
  const query: Record<string, string> = {
    jql,
    fields: SEARCH_FIELDS,
    maxResults: String(SEARCH_PAGE_SIZE),
  }
  for (const [key, value] of Object.entries(position)) {
    query[key] = String(value)
  }
  if (new URLSearchParams(query).toString().length > MAX_GET_QUERY_LENGTH) {
    const body = { jql, fields: SEARCH_FIELD_LIST, maxResults: SEARCH_PAGE_SIZE, ...position }
    return jiraCall(context, "POST", path, { body, signal, idempotent: true })
  }
  return jiraCall(context, "GET", path, { query, signal })
}

function cloudCursor(page: Record<string, unknown>, seen: Set<string>): string | undefined {
  const token = page.nextPageToken
  if (token === undefined || token === null) {
    if (page.isLast === false) {
      throw replyFailure(SEARCH_OPERATION, "nextPageToken", "a new page cursor")
    }
    return undefined
  }
  const next = textOf(token, SEARCH_OPERATION, "nextPageToken")
  if (!isPageToken(next)) {
    throw replyFailure(
      SEARCH_OPERATION,
      "nextPageToken",
      `1 to ${MAX_PAGE_TOKEN_CHARACTERS} characters`,
    )
  }
  if (seen.has(next)) {
    throw replyFailure(SEARCH_OPERATION, "nextPageToken", "a new page cursor")
  }
  seen.add(next)
  return next
}

function datacenterCursor(
  page: Record<string, unknown>,
  cursor: string | number | undefined,
  count: number,
): number | undefined {
  const { startAt, total } = page
  if (!(isNonNegativeSafeInteger(startAt) && isNonNegativeSafeInteger(total))) {
    throw replyFailure(SEARCH_OPERATION, "startAt and total", "whole numbers")
  }
  if (startAt !== (cursor ?? 0)) {
    throw replyFailure(SEARCH_OPERATION, "startAt", "the requested offset")
  }
  const next = startAt + count
  if (next >= total) {
    return undefined
  }
  if (count === 0) {
    throw replyFailure(SEARCH_OPERATION, "issues", "a non-empty page before the end")
  }
  return next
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
  { only, scan }: WorkItemsOptions,
): Promise<readonly WorkItem[]> {
  const ordered = orderedQuery(jql, only)
  if (context.deployment === "cloud") {
    await requireAcceptedQuery(context, ordered, signal)
  }
  const seen = new Set<string>()
  let cursor: string | number | undefined
  if (only === undefined) {
    cursor = scan?.cursor
  }
  if (typeof cursor === "string") {
    seen.add(cursor)
  }
  const items: WorkItem[] = []
  await repeatSequentially(async (index) => {
    const reply = await searchPage(context, ordered, cursor, signal)
    const page = recordOf(reply, SEARCH_OPERATION, "a page")
    const issues = listOf(page.issues, SEARCH_OPERATION, "issues")
    for (const issue of issues) {
      items.push(issueItem(context.site, issue, items.length))
    }
    if (context.deployment === "cloud") {
      cursor = cloudCursor(page, seen)
    } else {
      cursor = datacenterCursor(page, cursor, issues.length)
    }
    if (cursor === undefined) {
      return
    }
    if (index + 1 < MAX_SERVICE_PAGES) {
      return REPEAT
    }
    if (only === undefined && scan !== undefined) {
      scan.nextPage = scan.firstPage + MAX_SERVICE_PAGES
      scan.cursor = cursor
    }
  })
  if (only === undefined) {
    return items
  }
  return items.filter((item) => item.key === only)
}

export { MAX_GET_QUERY_LENGTH, OLDEST_FIRST, SEARCH_PAGE_SIZE, searchIssues }
