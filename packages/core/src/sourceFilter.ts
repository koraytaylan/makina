/**
 * The selection of the work makina takes: which issues a GitHub or GitLab source, or work items an Azure Boards source, admits, and which
 * plan records the modes choose on their own. One rule serves both services, so a server that
 * filters less than it was asked never widens what makina takes.
 */
import { asRefusal, plainFailureCause } from "./errorMessage.ts"
import { PLAN_STATUS_DOCUMENT, planDirPath, planStatusPath } from "./planPaths.ts"
import { sha256Hex } from "./sha256.ts"
import { planTitleFromStatus, readRecordOr } from "./status.ts"
import type { IssueFilter, PlanFilter } from "./types.ts"

/** What the filter reads of one issue a service listed. */
interface IssueFacts {
  readonly title: string
  readonly labels: readonly string[]
  /** The account names the issue is assigned to. */
  readonly assignees: readonly string[]
  /** The title of the issue's milestone; undefined without one. */
  readonly milestone: string | undefined
}

/** The separator both services read between the labels of a query, which would make one label several. */
const LABEL_SEPARATOR = ","

function issueScanKey(filter: IssueFilter): string {
  return sha256Hex(JSON.stringify([filter.labels, filter.assignee, filter.milestone, filter.title]))
}

/** Whether `text` contains `part`, case ignored. */
function containsText(text: string, part: string): boolean {
  return text.toLowerCase().includes(part.toLowerCase())
}

/** Whether `names` holds `name`, case ignored: both services compare labels and account names so. */
function holdsName(names: readonly string[], name: string): boolean {
  const wanted = name.toLowerCase()
  return names.some((candidate) => candidate.toLowerCase() === wanted)
}

/**
 * Whether `issue` meets every condition of `filter` that only people the repository trusts can set:
 * its labels, its assignee and its milestone. A title is none, since whoever opens an issue chooses
 * it. This is what makes an item's text trusted; a sub-issue of such an item is trusted by descent
 * (`packages/core/src/sourceGithubParts.ts`), whether or not it meets these conditions itself.
 */
function issueTrusted(filter: IssueFilter, issue: Omit<IssueFacts, "title">): boolean {
  return (
    filter.labels.every((label) => holdsName(issue.labels, label)) &&
    (filter.assignee === undefined || holdsName(issue.assignees, filter.assignee)) &&
    (filter.milestone === undefined || issue.milestone === filter.milestone)
  )
}

/** Whether `issue` meets every condition `filter` gives. */
function issueSelected(filter: IssueFilter, issue: IssueFacts): boolean {
  return (
    issueTrusted(filter, issue) &&
    (filter.title === undefined || containsText(issue.title, filter.title))
  )
}

/**
 * `filter` when a service can be asked for it: every label one non-blank label without a comma, and
 * at least one condition only people the repository trusts can set (a label, an assignee or a
 * milestone), since anyone who may open an issue chooses its title.
 * @throws {Error} A refusal naming the service and what is wrong; nothing is sent.
 */
function queryableFilter(filter: IssueFilter, service: string): IssueFilter {
  const bad = filter.labels.find((label) => label.trim() === "" || label.includes(LABEL_SEPARATOR))
  if (bad !== undefined) {
    throw new Error(
      asRefusal(`the ${service} issue label "${bad}" must be one non-empty label without a comma`),
    )
  }
  if (
    filter.labels.length === 0 &&
    filter.assignee === undefined &&
    filter.milestone === undefined
  ) {
    throw new Error(
      asRefusal(
        `a ${service} source needs a label, an assignee or a milestone to select issues by, since anyone who may open an issue chooses its title`,
      ),
    )
  }
  return filter
}

/** The labels of a query: comma-joined, which both services read as every one of them. */
function labelQuery(filter: IssueFilter): Record<string, string> {
  if (filter.labels.length === 0) {
    return {}
  }
  return { labels: filter.labels.join(LABEL_SEPARATOR) }
}

/** Whether the plan `plan` is one `filter` selects; every plan is without a filter. */
function planSelected(
  filter: PlanFilter | undefined,
  plan: { readonly slug: string; readonly title: string },
): boolean {
  return (
    filter === undefined ||
    containsText(plan.title, filter.title) ||
    containsText(plan.slug, filter.title)
  )
}

/** Recheck a mode's title selection after a notice or request lookup without rescanning other plans. */
async function currentPlanSelected(
  root: string,
  slug: string,
  filter: PlanFilter | undefined,
): Promise<boolean> {
  if (planSelected(filter, { slug, title: slug })) {
    return true
  }
  try {
    const text = await readRecordOr(planStatusPath(planDirPath(root, slug)), "")
    return planSelected(filter, { slug, title: planTitleFromStatus(text, slug) })
  } catch (error) {
    throw new Error(`could not read ${PLAN_STATUS_DOCUMENT} (${plainFailureCause(error)})`, {
      cause: error,
    })
  }
}

export type { IssueFacts }
export {
  currentPlanSelected,
  issueScanKey,
  issueSelected,
  LABEL_SEPARATOR,
  labelQuery,
  planSelected,
  queryableFilter,
}
