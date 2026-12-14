/**
 * The GitHub work source: a repository's open issues that its issue filter selects, each with its
 * sub-issues as its parts.
 */
import { STATE_REASON_KEY } from "./externalKeys.ts"
import {
  type GithubApi,
  type GithubConnection,
  githubApi,
  githubKeyNumber,
  truncatedListing,
} from "./githubApi.ts"
import type { HttpLimits } from "./httpClient.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { mapBounded } from "./sequential.ts"
import { issueSelected, labelQuery, queryableFilter } from "./sourceFilter.ts"
import { type RepliedIssue, repliedIssue } from "./sourceGithubIssue.ts"
import { itemWithParts, withoutSelectedSubIssues } from "./sourceGithubParts.ts"
import { itemIssue, READ_CONCURRENCY, readWorkItem } from "./sourceGithubRead.ts"
import type { IssueFilter } from "./types.ts"
import type { WorkItem, WorkItemsOptions, WorkSource } from "./workSource.ts"

/** What a work item key names on GitHub. */
const ISSUE_NOUN = "issue"
/** How every failure names the listing. */
const LISTING = "the open issues the source's filter selects"

/**
 * The open issues `filter` selects, oldest first, within the client's page cap. GitHub is asked for
 * the labels and the assignee; every condition is checked again on each issue it returns. An issue
 * with sub-issues is read with them, one listing after another, and a selected issue that is a
 * sub-issue of another selected one is that one's part, not an item.
 * @throws {HttpRequestError} When the listing stops at the page cap and the filter holds a milestone
 * or a title, which are matched only on the issues returned: the selected ones may all lie past it.
 */
async function selectedIssues(
  api: GithubApi,
  filter: IssueFilter,
  signal: AbortSignal | undefined,
  options?: WorkItemsOptions & { readonly listedIssues?: WeakMap<WorkItem, RepliedIssue> },
): Promise<readonly WorkItem[]> {
  const listedIssues = options?.listedIssues
  const query: Record<string, string> = {
    state: "open",
    ...labelQuery(filter),
    sort: "created",
    direction: "asc",
  }
  if (filter.assignee !== undefined) {
    query.assignee = filter.assignee
  }
  const { items, truncated } = await api.list("/issues", query, LISTING, signal)
  if (truncated && (filter.milestone !== undefined || filter.title !== undefined)) {
    throw truncatedListing(LISTING)
  }
  const selected = items.flatMap((value) => {
    const issue = repliedIssue(value, LISTING)
    if (issue === undefined || !issueSelected(filter, issue.facts)) {
      return []
    }
    return [issue]
  })
  const topLevel = withoutSelectedSubIssues(selected)
  if (options?.includeParts === false) {
    return topLevel.map((issue) => {
      const item: WorkItem = {
        key: issue.key,
        title: issue.title,
        body: issue.body,
        url: issue.url,
      }
      listedIssues?.set(item, issue)
      return item
    })
  }
  const bounds: { parent?: AbortSignal } = {}
  if (signal !== undefined) {
    bounds.parent = signal
  }
  return await mapBounded(
    topLevel,
    READ_CONCURRENCY,
    (issue, _index, bound) => itemWithParts(api, issue, bound),
    bounds,
  )
}

/** The id of the comment GitHub's reply to a post describes, as text; undefined when the reply names none. */
function postedCommentId(reply: unknown): string | undefined {
  if (isPlainRecord(reply) && isPositiveSafeInteger(reply.id)) {
    return String(reply.id)
  }
  return undefined
}

/**
 * The work source of the GitHub repository `connection` names, admitting the open issues `settings`
 * selects. Refused when the repository is not `owner/name` or the filter cannot be asked for.
 */
function githubSource(
  connection: GithubConnection,
  settings: IssueFilter,
  limits?: HttpLimits,
): WorkSource {
  const api = githubApi(connection, limits)
  const filter = queryableFilter(settings, "GitHub")
  const listedIssues = new WeakMap<WorkItem, RepliedIssue>()
  return {
    name: "GitHub",
    items: (signal, options) => selectedIssues(api, filter, signal, { ...options, listedIssues }),
    withParts: async (item, signal) => {
      const issue = listedIssues.get(item) ?? (await itemIssue(api, item, signal))
      return itemWithParts(api, issue, signal)
    },
    read: (item, own, signal) => readWorkItem(api, item, own, signal),
    comment: async (item, text, signal) => {
      const number = githubKeyNumber(item.key, ISSUE_NOUN)
      const reply = await api.send("POST", `/issues/${number}/comments`, { body: text }, signal)
      return postedCommentId(reply)
    },
    mark: async (item, mark, signal) => {
      const number = githubKeyNumber(item.key, ISSUE_NOUN)
      if (mark === "done") {
        const closed = { state: "closed", [STATE_REASON_KEY]: "completed" }
        await api.send("PATCH", `/issues/${number}`, closed, signal)
      }
    },
  }
}

export { githubSource }
