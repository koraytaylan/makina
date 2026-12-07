/** The issue filter of a GitHub, GitLab or Azure Boards `[source]`: which items makina takes, refused at parse time. */
import { nonBlankText } from "./configTable.ts"
import { LABEL_SEPARATOR } from "./sourceFilter.ts"
import type { IssueFilter, SourceSettings } from "./types.ts"

/** The labels an issue carries to be taken, when the file names none. */
const DEFAULT_SOURCE_LABELS: readonly string[] = ["makina"]
/** The most labels `source.labels` may list. */
const MAX_SOURCE_LABELS = 10
/** The longest label, milestone or title text a filter may hold, in UTF-16 code units. */
const MAX_FILTER_TEXT_CHARACTERS = 255
/** One account name as both services spell it, without the `@` a person may write before it. */
const ACCOUNT_NAME = /^[A-Za-z0-9._-]{1,255}$/u
/**
 * An Azure DevOps account as a work item names it: the sign-in address (`ada@example.com`) or, on a
 * server, `DOMAIN\\user`. It holds no space, quote, comma or semicolon, so it stands in a query as it is.
 */
const AZURE_ACCOUNT_NAME = /^[^\s'",;<>]{1,255}$/u
/** The tag separator Azure Boards keeps its tags apart with, which would make one label several. */
const AZURE_TAG_SEPARATOR = ";"
/** The assignee values GitHub reads as "assigned to nobody" or "to anyone", not as an account. */
const RESERVED_ASSIGNEES: ReadonlySet<string> = new Set(["none", "*"])
/** The prefix a person may write before an account name. */
const MENTION = "@"

const TRUST_REFUSAL =
  "factory.toml: source.labels may be empty only beside source.assignee or source.milestone: a label, an assignee and a milestone can be set only by people the repository trusts with that, while anyone who may open an issue chooses its title, so a title alone, or no condition at all, would let strangers hand makina work"

/**
 * Non-blank text a filter setting holds, within {@link MAX_FILTER_TEXT_CHARACTERS}.
 * @throws {Error} When the value is not such text.
 */
function boundedFilterText(value: unknown, setting: string): string {
  const text = nonBlankText(value, setting)
  if (text.length > MAX_FILTER_TEXT_CHARACTERS) {
    throw new Error(
      `factory.toml: ${setting} must be at most ${MAX_FILTER_TEXT_CHARACTERS} characters`,
    )
  }
  return text
}

/** `source.labels`: 0 to 10 distinct labels, each non-blank and without a comma; `["makina"]` when absent. */
function sourceLabels(value: unknown, kind: SourceSettings["kind"]): string[] {
  if (value === undefined) {
    return [...DEFAULT_SOURCE_LABELS]
  }
  if (!Array.isArray(value) || value.length > MAX_SOURCE_LABELS) {
    throw new Error(
      `factory.toml: source.labels must be a list of at most ${MAX_SOURCE_LABELS} labels`,
    )
  }
  const labels = value.map((entry: unknown) => boundedFilterText(entry, "source.labels"))
  if (labels.some((label) => label.includes(LABEL_SEPARATOR))) {
    throw new Error(
      "factory.toml: source.labels must not hold a comma, which both services read as a separator between labels",
    )
  }
  if (kind === "azure" && labels.some((label) => label.includes(AZURE_TAG_SEPARATOR))) {
    throw new Error(
      `factory.toml: source.labels must not hold a '${AZURE_TAG_SEPARATOR}', which Azure Boards reads as a separator between tags`,
    )
  }
  const folded = labels.map((label) => label.toLowerCase())
  const repeated = labels.find((_label, index) => folded.indexOf(folded[index] ?? "") !== index)
  if (repeated !== undefined) {
    throw new Error(`factory.toml: source.labels lists "${repeated}" twice`)
  }
  return labels
}

/** `source.assignee` of an Azure DevOps source: one account, as its sign-in name spells it. */
function azureAssignee(value: unknown): string {
  const text = nonBlankText(value, "source.assignee")
  if (!AZURE_ACCOUNT_NAME.test(text)) {
    throw new Error(
      "factory.toml: source.assignee must be one account's sign-in name, such as ada@example.com, without spaces, quotes or commas",
    )
  }
  return text
}

/** `source.assignee`: one account name, stored without a leading `@`. */
function sourceAssignee(value: unknown): string {
  const text = nonBlankText(value, "source.assignee")
  let name = text
  if (name.startsWith(MENTION)) {
    name = name.slice(MENTION.length)
  }
  if (!ACCOUNT_NAME.test(name)) {
    throw new Error(
      "factory.toml: source.assignee must be one account name, with or without a leading @: letters, digits, '.', '_' and '-', without spaces or commas",
    )
  }
  if (RESERVED_ASSIGNEES.has(name.toLowerCase())) {
    throw new Error(
      `factory.toml: source.assignee "${name}" would select issues by whether they are assigned, not to whom; name one account`,
    )
  }
  return name
}

/**
 * The issue filter `[source]` sets. Every condition given must hold, and the labels may be empty
 * only beside an assignee or a milestone (see {@link TRUST_REFUSAL}).
 * @throws {Error} Naming the first setting that is malformed.
 */
function issueFilter(
  table: Record<string, unknown>,
  kind: SourceSettings["kind"] = "github",
): IssueFilter {
  const filter: IssueFilter = { labels: sourceLabels(table.labels, kind) }
  if (table.assignee !== undefined) {
    if (kind === "azure") {
      filter.assignee = azureAssignee(table.assignee)
    } else {
      filter.assignee = sourceAssignee(table.assignee)
    }
  }
  if (table.milestone !== undefined) {
    filter.milestone = boundedFilterText(table.milestone, "source.milestone")
  }
  if (table.title !== undefined) {
    filter.title = boundedFilterText(table.title, "source.title")
  }
  if (
    filter.labels.length === 0 &&
    filter.assignee === undefined &&
    filter.milestone === undefined
  ) {
    throw new Error(TRUST_REFUSAL)
  }
  return filter
}

export { boundedFilterText, issueFilter, MAX_FILTER_TEXT_CHARACTERS, MAX_SOURCE_LABELS }
