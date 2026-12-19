/**
 * The work the settings select, in plain words: the one phrase the watch's start line, its status
 * and the intake notices name the selection in force with.
 */
import { countOf } from "./countText.ts"
import { DEFAULT_REMOTE } from "./services.ts"
import type { FactoryConfig, IssueFilter, PlanFilter } from "./types.ts"

/** What each issue tracker is called. */
const SERVICE_NAMES = { github: "GitHub", gitlab: "GitLab", azure: "Azure DevOps" } as const

/** `text` in double quotes, its own quotes and backslashes escaped. */
function quoted(text: string): string {
  return JSON.stringify(text)
}

/** `parts` as a list a person reads: "a", "a and b", "a, b and c". */
function listed(parts: readonly string[]): string {
  const last = parts.at(-1) ?? ""
  if (parts.length < 2) {
    return last
  }
  return `${parts.slice(0, -1).join(", ")} and ${last}`
}

/** The conditions an issue filter gives, each as a phrase. */
function issueConditions(filter: IssueFilter, azure: boolean): string[] {
  const conditions: string[] = []
  let labelWord = "labelled"
  let milestoneWord = "milestone"
  if (azure) {
    labelWord = "tagged"
    milestoneWord = "iteration"
  }
  if (filter.labels.length > 0) {
    conditions.push(`${labelWord} ${listed(filter.labels.map(quoted))}`)
  }
  if (filter.assignee !== undefined) {
    conditions.push(`assigned to ${filter.assignee}`)
  }
  if (filter.milestone !== undefined) {
    conditions.push(`in the ${milestoneWord} ${quoted(filter.milestone)}`)
  }
  if (filter.title !== undefined) {
    conditions.push(`whose title contains ${quoted(filter.title)}`)
  }
  return conditions
}

/** The repository or project a GitHub, GitLab or Azure DevOps source reads, as its settings name it or as the remote does. */
function sourcePlace(config: FactoryConfig, kind: keyof typeof SERVICE_NAMES): string {
  let named = config.gitlab?.project
  if (kind === "github") {
    named = config.github?.repository
  }
  if (kind === "azure") {
    named = config.azure?.project
  }
  return named ?? `the repository of the remote ${config.delivery?.remote ?? DEFAULT_REMOTE}`
}

/** The plans the modes choose on their own: every approved plan, or those `filter` selects. */
function planSelection(filter: PlanFilter | undefined): string {
  if (filter === undefined) {
    return "the approved plans"
  }
  return `the approved plans whose title or slug contains ${quoted(filter.title)}`
}

/**
 * The work `config` selects, for example `GitHub issues of owner/name labelled "makina" and
 * assigned to octocat`, or `the approved plans` when the source is the plan records.
 */
function sourceSelection(config: FactoryConfig): string {
  const { source } = config
  if (source === undefined) {
    return planSelection(config.planFilter)
  }
  if (source.kind === "jira") {
    return `Jira items the filter ${quoted(source.jql)} admits`
  }
  let noun = "issues"
  if (source.kind === "azure") {
    noun = "work items"
  }
  const issues = `${SERVICE_NAMES[source.kind]} ${noun} of ${sourcePlace(config, source.kind)}`
  return `${issues} ${listed(issueConditions(source, source.kind === "azure"))}`
}

/** The clause naming how many unfinished plans the plan filter leaves out, or undefined when none. */
function plansLeftOutText(filter: PlanFilter | undefined, leftOut: number): string | undefined {
  if (filter === undefined || leftOut === 0) {
    return undefined
  }
  return `the plan filter source.title = ${quoted(filter.title)} leaves out ${countOf(leftOut, "unfinished plan")}`
}

export { planSelection, plansLeftOutText, sourceSelection }
