/**
 * Jira Cloud's check of a JQL query before it is searched. Cloud's enhanced search answers a query
 * that names an unknown field, project or status with an empty list and no error, so a mistyped
 * filter would read as "no new issue" for good. Its parse operation
 * (`POST /rest/api/2/jql/parse`, which changes nothing) says what is wrong with a query. Jira Data
 * Center's search refuses such a query itself and has no need of this.
 */
import { printableExcerpt } from "./excerpt.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { type JiraContext, jiraCall, listOf, recordOf, textOf } from "./jiraApi.ts"
import { sha256Hex } from "./sha256.ts"

const PARSE_PATH = "/jql/parse"
const PARSE_OPERATION = "the check of the query"
/** Jira's strictest validation: an unknown field, value or function is an error. */
const STRICT_VALIDATION = { validation: "strict" }
/** Cap on Jira's own messages about a query, quoted in a refusal. */
const MAX_QUERY_ERRORS_CHARACTERS = 600
/** Queries remembered as accepted before the memory starts again, so it never grows unbounded. */
const MAX_ACCEPTED_QUERIES = 64

/**
 * The queries Jira accepted in this process, each as the digest of its site, account and text, so a
 * query is checked once and not on every look at the tracker. No digest can be turned back into the
 * credential it covers.
 */
function acceptedQueries(): Set<string> {
  return reloadSafeRegistry("jira.acceptedQueries", () => new Set<string>())
}

/** What Jira says is wrong with `jql`, one message per fault; none for a query it accepts. */
async function queryErrors(
  context: JiraContext,
  jql: string,
  signal: AbortSignal | undefined,
): Promise<readonly string[]> {
  const body = { queries: [jql] }
  const reply = recordOf(
    await jiraCall(context, "POST", PARSE_PATH, {
      query: STRICT_VALIDATION,
      body,
      idempotent: true,
      signal,
    }),
    PARSE_OPERATION,
    "a reply",
  )
  const [first] = listOf(reply.queries, PARSE_OPERATION, "queries")
  const parsed = recordOf(first, PARSE_OPERATION, "queries[0]")
  if (parsed.errors === undefined || parsed.errors === null) {
    return []
  }
  return listOf(parsed.errors, PARSE_OPERATION, "queries[0].errors").map((value, index) =>
    textOf(value, PARSE_OPERATION, `queries[0].errors[${index}]`),
  )
}

/**
 * Resolve once Jira Cloud accepts `jql`, asking it at most once per process for the same site,
 * account and query. A check that cannot be made fails as its request does, so a query is never
 * searched unchecked.
 * @throws {Error} Naming Jira's own messages when the query has a fault.
 */
async function requireAcceptedQuery(
  context: JiraContext,
  jql: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const accepted = acceptedQueries()
  const digest = sha256Hex(JSON.stringify([context.site, context.authorization, jql]))
  if (accepted.has(digest)) {
    return
  }
  const errors = await queryErrors(context, jql, signal)
  if (errors.length > 0) {
    const messages = printableExcerpt(errors.join(" "), MAX_QUERY_ERRORS_CHARACTERS)
    throw new Error(`Jira does not accept the query in source.jql: ${messages}`)
  }
  if (accepted.size >= MAX_ACCEPTED_QUERIES) {
    accepted.clear()
  }
  accepted.add(digest)
}

export { MAX_ACCEPTED_QUERIES, requireAcceptedQuery }
