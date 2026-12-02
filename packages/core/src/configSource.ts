import { nonBlankText, refuseUnknownKeys, tableValue } from "./configTable.ts"
import {
  APPROVAL_MODES,
  type ApprovalMode,
  type FactoryConfig,
  type SourceSettings,
} from "./types.ts"

/** The sources an objective can come from; `plans` is the plan records themselves. */
const SOURCE_KINDS = ["plans", "github", "jira"] as const

/** The keys `[source]` takes for each kind, in the order a refusal lists them. */
const PLANS_KEYS = ["kind"] as const
const GITHUB_SOURCE_KEYS = ["kind", "approve", "label"] as const
const JIRA_SOURCE_KEYS = ["kind", "approve", "jql", "started", "done"] as const

/** The label GitHub issues carry to be taken, when the file names none. */
const DEFAULT_SOURCE_LABEL = "makina"

const APPROVE_REFUSAL =
  "factory.toml: source.approve must be 'manual' or 'automatic' and has no default: 'manual' waits for a person to approve each plan, 'automatic' approves it in code once it has passed review"

/**
 * Read `[source]` into `config`. `kind = "plans"` is the default spelt out and leaves `source`
 * absent; a tracker kind needs the table of the service it reads.
 * @throws {Error} When the table is malformed or its service table is missing.
 */
function applySource(raw: Record<string, unknown>, config: FactoryConfig): void {
  const table = tableValue(raw.source, "source")
  if (table === undefined) {
    return
  }
  const { kind } = table
  if (kind === "github") {
    refuseUnknownKeys(table, "source", GITHUB_SOURCE_KEYS, '[source] with kind = "github"')
    requireService(config.github, "github")
    config.source = githubSource(table)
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
    return
  }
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

function githubSource(table: Record<string, unknown>): SourceSettings {
  const approve = approvalMode(table.approve)
  let label = DEFAULT_SOURCE_LABEL
  if (table.label !== undefined) {
    label = sourceLabel(table.label)
  }
  return { kind: "github", approve, label }
}

/** GitHub's API separates the labels of a query with commas, so a label holding one cannot be asked for. */
function sourceLabel(value: unknown): string {
  const label = nonBlankText(value, "source.label")
  if (label.includes(",")) {
    throw new Error("factory.toml: source.label must not contain a comma")
  }
  return label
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
