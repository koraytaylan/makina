/** The GitHub work source: a repository's open issues that carry the configured label. */
import { asRefusal } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { HTML_URL_KEY, PULL_REQUEST_KEY, STATE_REASON_KEY } from "./externalKeys.ts"
import {
  type GithubApi,
  type GithubConnection,
  githubApi,
  githubKeyNumber,
  optionalReplyString,
  replyInteger,
  replyRecord,
  replyString,
} from "./githubApi.ts"
import { markedComment } from "./hostComment.ts"
import type { HttpLimits } from "./httpClient.ts"
import type { WorkItem, WorkSource } from "./workSource.ts"

/** Cap on one item's body, in UTF-16 code units. */
const MAX_ITEM_BODY_CHARACTERS = 20_000
/** What a work item key names on GitHub. */
const ISSUE_NOUN = "issue"
/** The separator of the issues listing's `labels`, which would make one label several. */
const LABEL_SEPARATOR = ","

/** The issue as a work item; undefined for a pull request, which the issues listing also returns. */
function issueItem(value: unknown, subject: string): WorkItem | undefined {
  const record = replyRecord(value, subject, "an issue")
  if (record[PULL_REQUEST_KEY] !== undefined) {
    return undefined
  }
  const number = replyInteger(record, "number", subject, "an issue number")
  const body = optionalReplyString(record, "body", subject, "an issue body") ?? ""
  return {
    key: String(number),
    title: replyString(record, "title", subject, "an issue title"),
    body: excerpt(body, MAX_ITEM_BODY_CHARACTERS),
    url: replyString(record, HTML_URL_KEY, subject, "an issue web URL"),
  }
}

/** The open issues labelled `label`, oldest first, within the client's page cap. */
async function labelledIssues(
  api: GithubApi,
  label: string,
  signal: AbortSignal | undefined,
): Promise<readonly WorkItem[]> {
  const subject = `the open issues labelled ${label}`
  const query = { state: "open", labels: label, sort: "created", direction: "asc" }
  const { items } = await api.list("/issues", query, subject, signal)
  return items.map((item) => issueItem(item, subject)).filter((item) => item !== undefined)
}

/** `label` when it names exactly one label; refused when it is empty or would name several. */
function issueLabel(label: string): string {
  if (label.trim() === "" || label.includes(LABEL_SEPARATOR)) {
    throw new Error(
      asRefusal(`the GitHub issue label "${label}" must be one non-empty label without a comma`),
    )
  }
  return label
}

/**
 * The work source of the GitHub repository `connection` names, admitting the open issues labelled
 * `settings.label`. Refused when the repository is not `owner/name` or the label is not one label.
 */
function githubSource(
  connection: GithubConnection,
  settings: { readonly label: string },
  limits?: HttpLimits,
): WorkSource {
  const api = githubApi(connection, limits)
  const label = issueLabel(settings.label)
  return {
    name: "GitHub",
    items: (signal) => labelledIssues(api, label, signal),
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
