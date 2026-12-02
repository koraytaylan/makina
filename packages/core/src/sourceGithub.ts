/** The GitHub work source: a repository's open issues that its issue filter selects. */
import { excerpt } from "./excerpt.ts"
import { HTML_URL_KEY, PULL_REQUEST_KEY, STATE_REASON_KEY } from "./externalKeys.ts"
import {
  type GithubApi,
  type GithubConnection,
  githubApi,
  githubKeyNumber,
  malformedReply,
  optionalReplyString,
  replyInteger,
  replyRecord,
  replyString,
} from "./githubApi.ts"
import { markedComment } from "./hostComment.ts"
import type { HttpLimits } from "./httpClient.ts"
import { isPlainRecord } from "./record.ts"
import { type IssueFacts, issueSelected, labelQuery, queryableFilter } from "./sourceFilter.ts"
import type { IssueFilter } from "./types.ts"
import type { WorkItem, WorkSource } from "./workSource.ts"

/** Cap on one item's body, in UTF-16 code units. */
const MAX_ITEM_BODY_CHARACTERS = 20_000
/** What a work item key names on GitHub. */
const ISSUE_NOUN = "issue"
/** How every failure names the listing. */
const LISTING = "the open issues the source's filter selects"

/** The names of a reply's list of named entries: each a string or an object with a string `key`. */
function replyNames(record: Record<string, unknown>, field: string, key: string): string[] {
  const entries = record[field]
  if (!Array.isArray(entries)) {
    throw malformedReply(LISTING, `an issue's ${field} list`)
  }
  return entries.map((entry: unknown) => {
    if (typeof entry === "string") {
      return entry
    }
    const named = replyRecord(entry, LISTING, `an issue's ${field}`)
    return replyString(named, key, LISTING, `an issue's ${field} ${key}`)
  })
}

/** The title of an issue's milestone; undefined when it has none. */
function milestoneTitle(record: Record<string, unknown>): string | undefined {
  const { milestone } = record
  if (milestone === null || milestone === undefined) {
    return undefined
  }
  if (!isPlainRecord(milestone)) {
    throw malformedReply(LISTING, "an issue's milestone")
  }
  return replyString(milestone, "title", LISTING, "an issue's milestone title")
}

/** The issue as a work item with what the filter reads; undefined for a pull request, which the listing also returns. */
function listedIssue(value: unknown): { item: WorkItem; facts: IssueFacts } | undefined {
  const record = replyRecord(value, LISTING, "an issue")
  if (record[PULL_REQUEST_KEY] !== undefined) {
    return undefined
  }
  const number = replyInteger(record, "number", LISTING, "an issue number")
  const title = replyString(record, "title", LISTING, "an issue title")
  const body = optionalReplyString(record, "body", LISTING, "an issue body") ?? ""
  const item = {
    key: String(number),
    title,
    body: excerpt(body, MAX_ITEM_BODY_CHARACTERS),
    url: replyString(record, HTML_URL_KEY, LISTING, "an issue web URL"),
  }
  const facts = {
    title,
    labels: replyNames(record, "labels", "name"),
    assignees: replyNames(record, "assignees", "login"),
    milestone: milestoneTitle(record),
  }
  return { item, facts }
}

/**
 * The open issues `filter` selects, oldest first, within the client's page cap. GitHub is asked for
 * the labels and the assignee; every condition is checked again on each issue it returns.
 */
async function selectedIssues(
  api: GithubApi,
  filter: IssueFilter,
  signal: AbortSignal | undefined,
): Promise<readonly WorkItem[]> {
  const query: Record<string, string> = {
    state: "open",
    ...labelQuery(filter),
    sort: "created",
    direction: "asc",
  }
  if (filter.assignee !== undefined) {
    query.assignee = filter.assignee
  }
  const { items } = await api.list("/issues", query, LISTING, signal)
  return items.flatMap((value) => {
    const issue = listedIssue(value)
    if (issue === undefined || !issueSelected(filter, issue.facts)) {
      return []
    }
    return [issue.item]
  })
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
  return {
    name: "GitHub",
    items: (signal) => selectedIssues(api, filter, signal),
    comment: async (item, text, signal) => {
      const number = githubKeyNumber(item.key, ISSUE_NOUN)
      await api.send("POST", `/issues/${number}/comments`, { body: markedComment(text) }, signal)
    },
    mark: async (item, mark, signal) => {
      const number = githubKeyNumber(item.key, ISSUE_NOUN)
      if (mark === "done") {
        const closed = { state: "closed", [STATE_REASON_KEY]: "completed" }
        await api.send("PATCH", `/issues/${number}`, closed, signal)
      }
    },
    reference: (item) => `Closes ${api.repository}#${githubKeyNumber(item.key, ISSUE_NOUN)}`,
  }
}

export { githubSource, MAX_ITEM_BODY_CHARACTERS }
