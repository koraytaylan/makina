/** One issue of a GitHub reply as the work source reads it: its text, what a filter reads and how it relates to other issues. */
import { excerpt } from "./excerpt.ts"
import {
  HTML_URL_KEY,
  PARENT_ISSUE_URL_KEY,
  PULL_REQUEST_KEY,
  REPOSITORY_URL_KEY,
  SUB_ISSUES_SUMMARY_KEY,
} from "./externalKeys.ts"
import {
  type GithubApi,
  githubKeyNumber,
  malformedReply,
  optionalReplyString,
  replyInteger,
  replyRecord,
  replyString,
} from "./githubApi.ts"
import { isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"
import type { IssueFacts } from "./sourceFilter.ts"

/** Cap on one item's body, in UTF-16 code units. */
const MAX_ITEM_BODY_CHARACTERS = 20_000

/** One issue a listing returned. Its title and body are untrusted text. */
interface RepliedIssue {
  /** The issue number as a work item's key. */
  readonly key: string
  readonly title: string
  /** The description, bounded; empty when the issue has none. */
  readonly body: string
  readonly url: string
  readonly facts: IssueFacts
  /** The API address GitHub gives the issue; undefined where the reply names none. */
  readonly address: string | undefined
  /** The API address of the repository that holds the issue. */
  readonly repository: string | undefined
  /** The API address of the issue this one is a sub-issue of. */
  readonly parent: string | undefined
  /** The sub-issues GitHub counts under the issue; undefined where the reply gives no summary. */
  readonly subIssues: number | undefined
}

/** The names of a reply's list of named entries: each a string or an object with a string `key`. */
function replyNames(
  record: Record<string, unknown>,
  list: { readonly field: string; readonly key: string },
  subject: string,
): string[] {
  const entries = record[list.field]
  if (!Array.isArray(entries)) {
    throw malformedReply(subject, `an issue's ${list.field} list`)
  }
  return entries.map((entry: unknown) => {
    if (typeof entry === "string") {
      return entry
    }
    const named = replyRecord(entry, subject, `an issue's ${list.field}`)
    return replyString(named, list.key, subject, `an issue's ${list.field} ${list.key}`)
  })
}

/** The title of an issue's milestone; undefined when it has none. */
function milestoneTitle(record: Record<string, unknown>, subject: string): string | undefined {
  const { milestone } = record
  if (milestone === null || milestone === undefined) {
    return undefined
  }
  if (!isPlainRecord(milestone)) {
    throw malformedReply(subject, "an issue's milestone")
  }
  return replyString(milestone, "title", subject, "an issue's milestone title")
}

/** The sub-issues the reply counts under an issue, when it includes a summary. */
function subIssueCount(record: Record<string, unknown>, subject: string): number | undefined {
  const summary = record[SUB_ISSUES_SUMMARY_KEY]
  if (summary === null || summary === undefined) {
    return undefined
  }
  if (!(isPlainRecord(summary) && isNonNegativeSafeInteger(summary.total))) {
    throw malformedReply(subject, "an issue's sub-issue count")
  }
  return summary.total
}

/**
 * The issue `value` holds; undefined for a pull request, which an issue listing also returns.
 * `subject` names the listing in a failure.
 * @throws {HttpRequestError} When the reply lacks a field or holds it with the wrong type.
 */
function repliedIssue(value: unknown, subject: string): RepliedIssue | undefined {
  const record = replyRecord(value, subject, "an issue")
  if (record[PULL_REQUEST_KEY] !== undefined) {
    return undefined
  }
  const number = replyInteger(record, "number", subject, "an issue number")
  const title = replyString(record, "title", subject, "an issue title")
  const body = optionalReplyString(record, "body", subject, "an issue body") ?? ""
  return {
    key: String(number),
    title,
    body: excerpt(body, MAX_ITEM_BODY_CHARACTERS),
    url: replyString(record, HTML_URL_KEY, subject, "an issue web URL"),
    facts: {
      title,
      labels: replyNames(record, { field: "labels", key: "name" }, subject),
      assignees: replyNames(record, { field: "assignees", key: "login" }, subject),
      milestone: milestoneTitle(record, subject),
    },
    address: optionalReplyString(record, "url", subject, "an issue address"),
    repository: optionalReplyString(
      record,
      REPOSITORY_URL_KEY,
      subject,
      "an issue's repository address",
    ),
    parent: optionalReplyString(record, PARENT_ISSUE_URL_KEY, subject, "an issue's parent address"),
    subIssues: subIssueCount(record, subject),
  }
}

/** Whether the issue `value` holds is open, by the state GitHub gives it. */
function repliedOpen(value: unknown, subject: string): boolean {
  const { state } = replyRecord(value, subject, "an issue")
  if (state !== "open" && state !== "closed") {
    throw malformedReply(subject, "an issue state")
  }
  return state === "open"
}

/** Read only from the configured repository, never by following a URL supplied in a reply. */
async function issueReply(
  api: GithubApi,
  key: string,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const number = githubKeyNumber(key, "issue")
  const reply = await api.send("GET", `/issues/${number}`, undefined, signal)
  const subject = `issue ${number}`
  if (
    replyInteger(replyRecord(reply, subject, "an issue"), "number", subject, "an issue number") !==
    number
  ) {
    throw malformedReply(subject, "the requested issue number")
  }
  return reply
}

export type { RepliedIssue }
export { issueReply, MAX_ITEM_BODY_CHARACTERS, repliedIssue, repliedOpen }
