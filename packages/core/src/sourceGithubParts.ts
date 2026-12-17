/**
 * A GitHub issue's sub-issues as the parts of its work item. They are read with the issue, and an
 * open one counts when it lies in the same repository and has no sub-issues of its own; otherwise
 * the issue is refused whole.
 *
 * A sub-issue is trusted by descent: it need not meet the source's label, assignee and milestone
 * conditions itself. Only a person with at least triage permission in the repository can make an
 * issue a sub-issue of another, exactly as only such a person can set a label, an assignee or a
 * milestone, so attaching it to an item the source selected is that person's act of trust. A closed
 * sub-issue is listed with its own title for the same reason. A sub-issue the conditions do not
 * select is still never an item of its own.
 */
import { type GithubApi, type GithubListing, malformedReply } from "./githubApi.ts"
import { NOT_FOUND_STATUS } from "./httpAttempt.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { issueSelected } from "./sourceFilter.ts"
import { issueReply, type RepliedIssue, repliedIssue, repliedOpen } from "./sourceGithubIssue.ts"
import type { IssueFilter } from "./types.ts"
import { ItemRetrievalError, type WorkItem, type WorkItemPart } from "./workSource.ts"

/** Sub-issues a refusal names before it counts the rest. */
const MAX_NAMED_SUB_ISSUES = 5

/** One sub-issue a listing returned. */
interface SubIssue {
  readonly issue: RepliedIssue
  readonly open: boolean
}

/** The issue entries and distinct repository/number pairs seen across all returned pages. */
interface SubIssueListing {
  readonly subIssues: readonly SubIssue[]
  readonly distinct: number
  readonly truncated: boolean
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
function partsRefusal(issue: RepliedIssue, listing: SubIssueListing): string | undefined {
  if (listing.truncated) {
    return "GitHub lists more sub-issues of it than can be read"
  }
  const open = listing.subIssues.filter((sub) => sub.open).map((sub) => sub.issue)
  const foreign = open.filter((sub) => !inRepositoryOf(issue, sub))
  if (foreign.length > 0) {
    return `its open sub-issues must be in the same repository to be read and closed with it, and these are not: ${namedIssues(foreign, (sub) => sub.url)}`
  }
  const nested = open.filter((sub) => (sub.subIssues ?? 0) > 0)
  if (nested.length > 0) {
    return `its open sub-issues must have no sub-issues of their own, which are not read, and these have: ${namedIssues(nested, byNumber)}`
  }
  return undefined
}

/** The sub-issue as a part: an open one whole, a closed one by its key and title alone. */
function partOf(sub: SubIssue): WorkItemPart {
  const { issue, open } = sub
  const { key, title, url } = issue
  if (open) {
    return { key, title, ...issue.description, url, open }
  }
  return { key, title, body: "", url, open }
}

function repliedSubIssues(listing: GithubListing, subject: string): SubIssueListing {
  const subIssues = listing.items.flatMap((value): SubIssue[] => {
    const issue = repliedIssue(value, subject)
    if (issue === undefined) {
      return []
    }
    return [{ issue, open: repliedOpen(value, subject) }]
  })
  const distinct = new Set(
    subIssues.map(({ issue }) => JSON.stringify([issue.repository, issue.key])),
  ).size
  return { subIssues, distinct, truncated: listing.truncated }
}

/** A truncated list already refuses the item. Otherwise both the count and known children must agree. */
function listingProblem(
  listing: SubIssueListing,
  issue: RepliedIssue,
  selected: RepliedIssue,
): string | undefined {
  if (listing.truncated) {
    return undefined
  }
  const subject = `issue #${issue.key}`
  const total = issue.subIssues ?? selected.subIssues
  if (listing.distinct !== listing.subIssues.length) {
    let reported = ""
    if (total !== undefined) {
      reported = `, ${total} reported`
    }
    return `GitHub repeated sub-issues for ${subject} after a refresh (${listing.distinct} unique, ${listing.subIssues.length} listed${reported}).`
  }
  if (total !== undefined && listing.distinct !== total) {
    return `GitHub reports ${total} sub-issues for ${subject} but listed ${listing.distinct} after a refresh.`
  }
  if (selected.listedChildren !== undefined) {
    const keys = new Set(
      listing.subIssues
        .filter((sub) => inRepositoryOf(issue, sub.issue))
        .map((sub) => sub.issue.key),
    )
    for (const key of selected.listedChildren) {
      if (!keys.has(key)) {
        return `GitHub named ${subject} as the parent of #${key} but omitted that sub-issue after a refresh.`
      }
    }
  }
  return undefined
}

/** Remember the issue whose metadata and repository the reader must use for this item. */
function listedItem(
  issue: RepliedIssue,
  listedIssues: WeakMap<WorkItem, RepliedIssue>,
  details: Pick<WorkItem, "parts" | "refusal"> = {},
): WorkItem {
  const { key, title, description, url } = issue
  const item = { key, title, ...description, url, ...details }
  listedIssues.set(item, issue)
  return item
}

/**
 * A disagreement about the count or children rechecks selection once and reads the list without the cache. An issue no
 * longer selected drops out. A closed sub-issue of another repository is left out, since its
 * number would name another issue here.
 * @throws {HttpRequestError} When a request fails, a reply is malformed or listings still disagree.
 */
async function itemWithParts(
  api: GithubApi,
  selected: RepliedIssue,
  { filter, listedIssues }: { filter: IssueFilter; listedIssues: WeakMap<WorkItem, RepliedIssue> },
  signal: AbortSignal | undefined,
): Promise<WorkItem | undefined> {
  if (!selected.subIssues && selected.listedChildren === undefined) {
    return listedItem(selected, listedIssues)
  }
  const subject = `the sub-issues of issue ${selected.key}`
  const path = `/issues/${selected.key}/sub_issues`
  const readList = api.listCached ?? api.list
  let issue = selected
  let listing: SubIssueListing | undefined
  if (selected.subIssues) {
    listing = repliedSubIssues(await readList(path, {}, subject, signal), subject)
  }
  if (listing === undefined || listingProblem(listing, issue, selected) !== undefined) {
    const refreshed = await namedSelection(api, filter, signal, selected.key)
    if (refreshed === undefined) {
      return undefined
    }
    issue = refreshed
    listing = repliedSubIssues(await api.list(path, {}, subject, signal), subject)
    const problem = listingProblem(listing, issue, selected)
    if (problem !== undefined) {
      throw new ItemRetrievalError(
        "GitHub",
        `${problem} Check that the configured GitHub credential can see every sub-issue, then retry intake.`,
      )
    }
  }
  const refusal = partsRefusal(issue, listing)
  if (refusal !== undefined) {
    return listedItem(issue, listedIssues, { refusal })
  }
  const parts = listing.subIssues
    .filter((sub) => sub.open || inRepositoryOf(issue, sub.issue))
    .map(partOf)
  return listedItem(issue, listedIssues, { ...(parts.length > 0 && { parts }) })
}

/**
 * The issues of `selected` that are no sub-issue of another of them. A selected sub-issue of a
 * selected issue is a part of that issue's item, never an item of its own beside it.
 */
function withoutSelectedSubIssues(
  selected: readonly RepliedIssue[],
  listed: readonly RepliedIssue[],
): RepliedIssue[] {
  const children = new Map<string, Set<string>>()
  for (const { parent, key } of listed) {
    if (parent !== undefined) {
      const keys = children.get(parent) ?? new Set<string>()
      keys.add(key)
      children.set(parent, keys)
    }
  }
  const addresses = new Set(selected.flatMap((issue) => issue.address ?? []))
  return selected
    .filter((issue) => issue.parent === undefined || !addresses.has(issue.parent))
    .map((issue) => {
      if (issue.address !== undefined) {
        const listedChildren = children.get(issue.address)
        if (listedChildren !== undefined) {
          return { ...issue, listedChildren }
        }
      }
      return issue
    })
}

/** The parent of a sub-issue in this repository, given as a key for the configured API. */
function sameRepositoryParent(issue: RepliedIssue): { address: string; key: string } | undefined {
  if (issue.parent === undefined) {
    return undefined
  }
  if (issue.repository === undefined) {
    throw malformedReply(`issue #${issue.key}`, "the sub-issue's repository")
  }
  const prefix = `${issue.repository}/issues/`
  if (issue.parent.startsWith(prefix)) {
    return { address: issue.parent, key: issue.parent.slice(prefix.length) }
  }
  return undefined
}

/** Read a parent by key and verify the reply identifies the referenced issue before selecting it. */
async function parentSelected(
  api: GithubApi,
  filter: IssueFilter,
  { address, key }: { readonly address: string; readonly key: string },
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const reply = await issueReply(api, key, signal)
  const subject = `parent issue #${key}`
  const parent = repliedIssue(reply, subject)
  if (parent === undefined || parent.address !== address) {
    throw malformedReply(subject, "the referenced parent issue")
  }
  return repliedOpen(reply, subject) && issueSelected(filter, parent.facts)
}

/** A single issue must pass the same gate as a listed issue. A missing parent cannot establish eligibility. */
async function namedSelection(
  api: GithubApi,
  filter: IssueFilter,
  signal: AbortSignal | undefined,
  only: string,
): Promise<RepliedIssue | undefined> {
  let reply: unknown
  try {
    reply = await issueReply(api, only, signal)
  } catch (error) {
    if (error instanceof HttpRequestError && error.status === NOT_FOUND_STATUS) {
      return undefined
    }
    throw error
  }
  const subject = `issue #${only}`
  const issue = repliedIssue(reply, subject)
  if (issue === undefined || !repliedOpen(reply, subject) || !issueSelected(filter, issue.facts)) {
    return undefined
  }
  const parent = sameRepositoryParent(issue)
  if (parent !== undefined && (await parentSelected(api, filter, parent, signal))) {
    return undefined
  }
  return issue
}

export {
  inRepositoryOf,
  itemWithParts,
  listedItem,
  MAX_NAMED_SUB_ISSUES,
  namedSelection,
  parentSelected,
  sameRepositoryParent,
  withoutSelectedSubIssues,
}
