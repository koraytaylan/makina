import { boundedFilterText, issueFilter } from "./configIssueFilter.ts"
import { nonBlankText, refuseUnknownKeys, tableValue } from "./configTable.ts"
import {
  APPROVAL_MODES,
  type ApprovalMode,
  type FactoryConfig,
  type SourceSettings,
} from "./types.ts"

/** The sources an objective can come from; `plans` is the plan records themselves. */
const SOURCE_KINDS = ["plans", "github", "gitlab", "azure", "jira"] as const

/** The keys `[source]` takes for each kind, in the order a refusal lists them. */
const PLANS_KEYS = ["kind", "title"] as const
const ISSUE_SOURCE_KEYS = ["kind", "approve", "labels", "assignee", "milestone", "title"] as const
const AZURE_SOURCE_KEYS = [...ISSUE_SOURCE_KEYS, "started", "done"] as const
const JIRA_SOURCE_KEYS = ["kind", "approve", "jql", "started", "done"] as const
const ALL_SOURCE_KEYS = [...new Set([...PLANS_KEYS, ...AZURE_SOURCE_KEYS, ...JIRA_SOURCE_KEYS])]

/** The issue trackers `[source]` reads with an issue filter, and the service table each needs. */
const ISSUE_KINDS = ["github", "gitlab", "azure"] as const

/** The key an earlier `[source]` took, which `labels` replaced. */
const FORMER_LABEL_KEY = "label"

const APPROVE_REFUSAL =
  "factory.toml: source.approve must be 'manual' or 'automatic' and has no default: 'manual' waits for a person to approve each plan, 'automatic' approves it in code once it has passed review"

/**
 * Read `[source]` into `config`. `kind = "plans"` is the default spelt out and leaves `source`
 * absent, its optional `title` setting `planFilter`; a tracker kind needs the table of the service
 * it reads.
 * @throws {Error} When the table is malformed or its service table is missing.
 */
function applySource(raw: Record<string, unknown>, config: FactoryConfig): void {
  const table = tableValue(raw.source, "source")
  if (table === undefined) {
    return
  }
  const { kind } = table
  const issueKind = ISSUE_KINDS.find((candidate) => candidate === kind)
  if (issueKind !== undefined) {
    config.source = issueSource(table, issueKind, config)
    return
  }
  if (kind === "jira") {
    refuseUnknownKeys(table, "source", JIRA_SOURCE_KEYS, '[source] with kind = "jira"')
    requireService(config.jira, "jira")
    config.source = jiraSource(table)
    return
  }
  if (kind === "plans") {
    refuseUnknownKeys(table, "source", PLANS_KEYS, '[source] with kind = "plans"')
    if (table.title !== undefined) {
      config.planFilter = { title: boundedFilterText(table.title, "source.title") }
    }
    return
  }
  refuseUnknownKeys(table, "source", ALL_SOURCE_KEYS)
  throw new Error(
    `factory.toml: source.kind must be ${SOURCE_KINDS.map((k) => `'${k}'`).join(", ")}`,
  )
}

function requireService(settings: unknown, service: string): void {
  if (settings === undefined) {
    throw new Error(`factory.toml: source.kind '${service}' needs a [${service}] table`)
  }
}

function approvalMode(value: unknown): ApprovalMode {
  const mode = APPROVAL_MODES.find((candidate) => candidate === value)
  if (mode === undefined) {
    throw new Error(APPROVE_REFUSAL)
  }
  return mode
}

/**
 * The source of a GitHub or GitLab project's issues or an Azure DevOps project's work items; the single
 * `label` of before is refused by name. Azure Boards states differ by process, so `started` and `done`
 * name the states it moves an item to, as Jira's name transitions, and the source sets none unless named.
 */
function issueSource(
  table: Record<string, unknown>,
  kind: (typeof ISSUE_KINDS)[number],
  config: FactoryConfig,
): SourceSettings {
  if (table[FORMER_LABEL_KEY] !== undefined) {
    throw new Error(
      `factory.toml: source.label is replaced by source.labels, a list of the labels every issue must carry, such as labels = ["makina"]`,
    )
  }
  let keys: readonly string[] = ISSUE_SOURCE_KEYS
  if (kind === "azure") {
    keys = AZURE_SOURCE_KEYS
  }
  refuseUnknownKeys(table, "source", keys, `[source] with kind = "${kind}"`)
  requireService(config[kind], kind)
  const approve = approvalMode(table.approve)
  if (kind === "azure") {
    return { kind, approve, ...azureStates(table), ...issueFilter(table, kind) }
  }
  return { kind, approve, ...issueFilter(table) }
}

/** The states an Azure Boards source moves an item to, each when the file names it. */
function azureStates(table: Record<string, unknown>): { started?: string; done?: string } {
  const states: { started?: string; done?: string } = {}
  if (table.started !== undefined) {
    states.started = nonBlankText(table.started, "source.started")
  }
  if (table.done !== undefined) {
    states.done = nonBlankText(table.done, "source.done")
  }
  return states
}

function jiraSource(table: Record<string, unknown>): SourceSettings {
  const approve = approvalMode(table.approve)
  if (table.jql === undefined) {
    throw new Error("factory.toml: source.jql is required when source.kind is 'jira'")
  }
  const source: SourceSettings = {
    kind: "jira",
    approve,
    jql: nonBlankText(table.jql, "source.jql"),
  }
  if (table.started !== undefined) {
    source.started = nonBlankText(table.started, "source.started")
  }
  if (table.done !== undefined) {
    source.done = nonBlankText(table.done, "source.done")
  }
  return source
}

export { applySource }
