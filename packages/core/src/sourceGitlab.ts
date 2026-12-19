/** The GitLab work source: a project's open issues that its issue filter selects. */
import {
  ASSIGNEE_USERNAME_KEY,
  ORDER_BY_KEY,
  STATE_EVENT_KEY,
  WEB_URL_KEY,
} from "./externalKeys.ts"
import {
  type GitlabCall,
  type GitlabConnection,
  gitlabList,
  gitlabPost,
  gitlabPut,
  issueKeyIid,
  replyFailure,
} from "./gitlabApi.ts"
import { withoutQuickActions } from "./gitlabNotes.ts"
import type { HttpLimits } from "./httpClient.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import {
  type IssueFacts,
  issueScanKey,
  issueSelected,
  labelQuery,
  queryableFilter,
} from "./sourceFilter.ts"
import type { IssueFilter } from "./types.ts"
import {
  trackerTarget,
  type WorkItem,
  type WorkItemScan,
  type WorkItemsOptions,
  type WorkSource,
  workItemBody,
} from "./workSource.ts"

/** How every failure names the listing. */
const LISTING = "the open issues the source's filter selects"

/** A string field of `record`, or the failure naming `what` it lacks. */
function replyText(record: Record<string, unknown>, key: string, what: string): string {
  const value = record[key]
  if (typeof value !== "string") {
    throw replyFailure(LISTING, `without ${what}`)
  }
  return value
}

/** The issue's labels: GitLab lists them as their names. */
function issueLabels(record: Record<string, unknown>): string[] {
  const { labels } = record
  if (!(Array.isArray(labels) && labels.every((label) => typeof label === "string"))) {
    throw replyFailure(LISTING, "without an issue's labels as a list of names")
  }
  return labels
}

/** The usernames the issue is assigned to. */
function issueAssignees(record: Record<string, unknown>): string[] {
  const { assignees } = record
  if (!Array.isArray(assignees)) {
    throw replyFailure(LISTING, "without an issue's assignees list")
  }
  return assignees.map((assignee: unknown) => {
    if (!isPlainRecord(assignee)) {
      throw replyFailure(LISTING, "with an issue assignee that is not an object")
    }
    return replyText(assignee, "username", "an issue assignee's username")
  })
}

/** The title of the issue's milestone; undefined when it has none. */
function milestoneTitle(record: Record<string, unknown>): string | undefined {
  const { milestone } = record
  if (milestone === null || milestone === undefined) {
    return undefined
  }
  if (!isPlainRecord(milestone)) {
    throw replyFailure(LISTING, "with an issue milestone that is not an object")
  }
  return replyText(milestone, "title", "an issue milestone's title")
}

/** One listed issue as a work item keyed by its iid, with what the filter reads. */
function listedIssue(value: unknown): { item: WorkItem; facts: IssueFacts } {
  if (!isPlainRecord(value)) {
    throw replyFailure(LISTING, "with something other than an issue")
  }
  const { iid, description } = value
  if (!isPositiveSafeInteger(iid)) {
    throw replyFailure(LISTING, "without an issue number (iid)")
  }
  if (description !== null && description !== undefined && typeof description !== "string") {
    throw replyFailure(LISTING, "with an issue description that is not text")
  }
  const title = replyText(value, "title", "an issue title")
  const item = {
    key: String(iid),
    title,
    ...workItemBody(description ?? ""),
    url: replyText(value, WEB_URL_KEY, "an issue web address"),
  }
  const facts = {
    title,
    labels: issueLabels(value),
    assignees: issueAssignees(value),
    milestone: milestoneTitle(value),
  }
  return { item, facts }
}

/**
 * The listing's query: GitLab filters by the labels, the assignee and the milestone. The title is
 * not asked for: GitLab's search matches whole words, and a text shorter than three characters only
 * a title that equals it, so it would leave out issues whose title contains the text.
 */
function issueQuery(filter: IssueFilter): Record<string, string> {
  const query: Record<string, string> = {
    state: "opened",
    ...labelQuery(filter),
    [ORDER_BY_KEY]: "created_at",
    sort: "asc",
  }
  if (filter.assignee !== undefined) {
    query[ASSIGNEE_USERNAME_KEY] = filter.assignee
  }
  if (filter.milestone !== undefined) {
    query.milestone = filter.milestone
  }
  return query
}

/**
 * The open issues `filter` selects, oldest first. Every condition is checked again on each issue
 * GitLab returns, the title among them, by the rule the GitHub source keeps too.
 */
async function selectedIssues(
  call: GitlabCall,
  filter: IssueFilter,
  { only, scan }: WorkItemsOptions,
): Promise<readonly WorkItem[]> {
  const query = issueQuery(filter)
  if (only !== undefined) {
    query["iids[]"] = String(issueKeyIid(only))
  }
  let queue: WorkItemScan | undefined
  if (only === undefined && filter.title === undefined) {
    queue = scan ?? { firstPage: 1 }
  }
  const entries = await gitlabList(call, "/issues", query, { subject: LISTING, scan: queue })
  return entries.flatMap((entry) => {
    const issue = listedIssue(entry)
    if ((only !== undefined && issue.item.key !== only) || !issueSelected(filter, issue.facts)) {
      return []
    }
    return [issue.item]
  })
}

/**
 * The work source of the GitLab project `connection` names, admitting the open issues `settings`
 * selects; `limits` bounds every request and is left out in production. Refused when the filter
 * cannot be asked for.
 */
function gitlabSource(
  connection: GitlabConnection,
  settings: IssueFilter,
  limits?: HttpLimits,
): WorkSource {
  const filter = queryableFilter(settings, "GitLab")
  const reach = (signal: AbortSignal | undefined): GitlabCall => ({ connection, limits, signal })
  return {
    target: trackerTarget("gitlab", connection.apiUrl, connection.project),
    scanKey: issueScanKey(filter),
    name: "GitLab",
    items: (signal, options = {}) => selectedIssues(reach(signal), filter, options),
    comment: async (item, text, signal) => {
      const iid = issueKeyIid(item.key)
      const body = withoutQuickActions(text)
      await gitlabPost(reach(signal), `/issues/${iid}/notes`, { body })
    },
    mark: async (item, mark, signal) => {
      const iid = issueKeyIid(item.key)
      if (mark === "done") {
        await gitlabPut(reach(signal), `/issues/${iid}`, { [STATE_EVENT_KEY]: "close" })
      }
    },
  }
}

export { gitlabSource }
