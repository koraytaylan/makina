/**
 * A GitHub issue's sub-issues as the parts of its work item. They are read with the issue, and an
 * open one counts only when it meets the source's own trusted conditions, lies in the same
 * repository and has no sub-issues of its own; otherwise the issue is refused whole.
 */
import type { GithubApi } from "./githubApi.ts"
import { issueTrusted } from "./sourceFilter.ts"
import { type RepliedIssue, repliedIssue, repliedOpen } from "./sourceGithubIssue.ts"
import type { IssueFilter } from "./types.ts"
import type { WorkItem, WorkItemPart } from "./workSource.ts"

/** Sub-issues a refusal names before it counts the rest. */
const MAX_NAMED_SUB_ISSUES = 5

/** One sub-issue a listing returned. */
interface SubIssue {
  readonly issue: RepliedIssue
  readonly open: boolean
}

/** The first of `issues` by `name`, the rest counted: `#4, #5 and 3 more`. */
function namedIssues(
  issues: readonly RepliedIssue[],
  name: (issue: RepliedIssue) => string,
): string {
  const shown = issues.slice(0, MAX_NAMED_SUB_ISSUES).map(name).join(", ")
  const rest = issues.length - MAX_NAMED_SUB_ISSUES
  if (rest > 0) {
    return `${shown} and ${rest} more`
  }
  return shown
}

function byNumber(issue: RepliedIssue): string {
  return `#${issue.key}`
}

/** Whether GitHub says `sub` lies in the repository of `issue`; an address it does not give proves nothing. */
function inRepositoryOf(issue: RepliedIssue, sub: RepliedIssue): boolean {
  return sub.repository !== undefined && sub.repository === issue.repository
}

/** Why `issue` cannot be taken with its sub-issues as they stand; undefined when it can. */
function partsRefusal(
  filter: IssueFilter,
  issue: RepliedIssue,
  listing: { readonly subIssues: readonly SubIssue[]; readonly truncated: boolean },
): string | undefined {
  if (listing.truncated) {
    return "GitHub lists more sub-issues of it than can be read"
  }
  const open = listing.subIssues.filter((sub) => sub.open).map((sub) => sub.issue)
  const foreign = open.filter((sub) => !inRepositoryOf(issue, sub))
  if (foreign.length > 0) {
    return `its open sub-issues must be in the same repository to be read and closed with it, and these are not: ${namedIssues(foreign, (sub) => sub.url)}`
  }
  const untrusted = open.filter((sub) => !issueTrusted(filter, sub.facts))
  if (untrusted.length > 0) {
    return `its open sub-issues must meet the source's label, assignee and milestone conditions for their text to be trusted, and these do not: ${namedIssues(untrusted, byNumber)}`
  }
  const nested = open.filter((sub) => sub.subIssues > 0)
  if (nested.length > 0) {
    return `its open sub-issues must have no sub-issues of their own, which are not read, and these have: ${namedIssues(nested, byNumber)}`
  }
  return undefined
}

/** The title a closed sub-issue is listed with: its own when the source trusts it, else none. */
function closedTitle(filter: IssueFilter, issue: RepliedIssue): string {
  if (issueTrusted(filter, issue.facts)) {
    return issue.title
  }
  return ""
}

/** The sub-issue as a part: an open one whole, a closed one by its key and title alone. */
function partOf(filter: IssueFilter, sub: SubIssue): WorkItemPart {
  const { issue, open } = sub
  const { key, url } = issue
  if (open) {
    return { key, title: issue.title, body: issue.body, url, open }
  }
  return { key, title: closedTitle(filter, issue), body: "", url, open }
}

/**
 * The work item of `issue`, with its sub-issues as its parts when GitHub counts any: one more
 * listing, of at most GitHub's own bound of sub-issues. A closed sub-issue of another repository is
 * left out, since its number would name another issue here.
 * @throws {HttpRequestError} When the listing fails or a sub-issue it returns is malformed.
 */
async function itemWithParts(
  api: GithubApi,
  filter: IssueFilter,
  issue: RepliedIssue,
  signal: AbortSignal | undefined,
): Promise<WorkItem> {
  const item: WorkItem = { key: issue.key, title: issue.title, body: issue.body, url: issue.url }
  if (issue.subIssues === 0) {
    return item
  }
  const subject = `the sub-issues of issue ${issue.key}`
  const { items, truncated } = await api.list(
    `/issues/${issue.key}/sub_issues`,
    {},
    subject,
    signal,
  )
  const subIssues = items.flatMap((value): SubIssue[] => {
    const replied = repliedIssue(value, subject)
    if (replied === undefined) {
      return []
    }
    return [{ issue: replied, open: repliedOpen(value, subject) }]
  })
  const refusal = partsRefusal(filter, issue, { subIssues, truncated })
  if (refusal !== undefined) {
    return { ...item, refusal }
  }
  const parts = subIssues
    .filter((sub) => sub.open || inRepositoryOf(issue, sub.issue))
    .map((sub) => partOf(filter, sub))
  if (parts.length === 0) {
    return item
  }
  return { ...item, parts }
}

/**
 * The issues of `selected` that are no sub-issue of another of them. A selected sub-issue of a
 * selected issue is a part of that issue's item, never an item of its own beside it.
 */
function withoutSelectedSubIssues(selected: readonly RepliedIssue[]): RepliedIssue[] {
  const addresses = new Set(selected.flatMap((issue) => issue.address ?? []))
  return selected.filter((issue) => issue.parent === undefined || !addresses.has(issue.parent))
}

export { inRepositoryOf, itemWithParts, MAX_NAMED_SUB_ISSUES, withoutSelectedSubIssues }
