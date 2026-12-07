/**
 * The edit of a factory.toml's `[source]` table: what the `watch` tool writes when a person says in
 * words which work the watch takes. The table is replaced whole, since a source is one choice and a
 * key of another kind left behind would be refused. Every other setting, comment and line ending is
 * kept, and a result that does not parse, or that changes anything besides the table, is refused
 * and never written.
 */
import { isDeepStrictEqual } from "node:util"
import { parse } from "smol-toml"
import { parseFactoryConfig } from "./config.ts"
import { ConfigEditError } from "./configEditValues.ts"
import {
  insertionBeforeTrailingBlanks,
  joinTomlLines,
  spliceTomlLines,
  splitTomlLines,
  tableBoundary,
} from "./configTomlLines.ts"
import { isPlainRecord } from "./record.ts"
import type { FactoryConfig } from "./types.ts"

const sourceHeaderPattern = /^\s*\[\s*(?:source|"source"|'source')\s*\]\s*(?:#.*)?$/u

/** A control character, which no setting of a source holds and a one-line TOML string cannot. */
const controlCharacterPattern = /\p{Cc}/u

/** The one setting of a source that is a list of texts. */
const LABELS_KEY = "labels"

/** Every setting a `[source]` table takes, in the order the table is written. */
const SOURCE_KEYS = [
  "kind",
  "approve",
  "jql",
  "started",
  "done",
  LABELS_KEY,
  "assignee",
  "milestone",
  "title",
] as const

/** The longest text one setting of a source may hold: room for a long JQL query, and no more. */
const MAX_SOURCE_TEXT_CHARACTERS = 4096

/** The most labels a source edit may name; the settings' own rules bound each of them. */
const MAX_SOURCE_LABELS = 64

/** A `[source]` table as it is written: each setting a text, and `labels` a list of texts. */
type SourceTable = Readonly<Record<string, string | readonly string[]>>

/**
 * One text of a source edit.
 * @throws {ConfigEditError} When it is not text, is blank, is too long or holds a control character.
 */
function sourceText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigEditError(`${name} must be text that is not blank`)
  }
  if (value.length > MAX_SOURCE_TEXT_CHARACTERS) {
    throw new ConfigEditError(`${name} must be at most ${MAX_SOURCE_TEXT_CHARACTERS} characters`)
  }
  if (controlCharacterPattern.test(value)) {
    throw new ConfigEditError(
      `${name} must be one line of text without control characters, such as a tab or a line break`,
    )
  }
  return value
}

/**
 * The labels of a source edit.
 * @throws {ConfigEditError} When they are not a bounded list of texts.
 */
function sourceLabels(value: unknown): readonly string[] {
  const name = `source.${LABELS_KEY}`
  if (!Array.isArray(value) || value.length > MAX_SOURCE_LABELS) {
    throw new ConfigEditError(`${name} must be a list of at most ${MAX_SOURCE_LABELS} labels`)
  }
  return value.map((label, index) => sourceText(label, `${name}[${index}]`))
}

/**
 * Narrow untrusted input to a table that can be written as one TOML declaration per setting. What
 * each kind of source takes, and which values, is judged by `parseFactoryConfig` on the edited
 * text, so the tool and the file never disagree.
 * @throws {ConfigEditError} When the input is not an object of known, well-typed settings.
 */
function validatedSourceTable(input: unknown): SourceTable {
  if (!isPlainRecord(input)) {
    throw new ConfigEditError("source must be an object")
  }
  const known: readonly string[] = SOURCE_KEYS
  const unknown = Object.keys(input).find((key) => !known.includes(key))
  if (unknown !== undefined) {
    throw new ConfigEditError(
      `unknown source setting '${unknown}'; a source takes ${SOURCE_KEYS.join(", ")}`,
    )
  }
  if (input.kind === undefined) {
    throw new ConfigEditError(
      "source.kind is required: 'plans', 'github', 'gitlab', 'azure' or 'jira'",
    )
  }
  const table: Record<string, string | readonly string[]> = {}
  for (const key of SOURCE_KEYS) {
    const value = input[key]
    if (value !== undefined && key === LABELS_KEY) {
      table[key] = sourceLabels(value)
    } else if (value !== undefined) {
      table[key] = sourceText(value, `source.${key}`)
    }
  }
  return table
}

/** The table's declarations, one per line. JSON's string escapes are TOML's basic-string escapes. */
function declarations(table: SourceTable): string[] {
  return SOURCE_KEYS.flatMap((key) => {
    const value = table[key]
    if (value === undefined) {
      return []
    }
    if (typeof value === "string") {
      return [`${key} = ${JSON.stringify(value)}`]
    }
    return [`${key} = [${value.map((label) => JSON.stringify(label)).join(", ")}]`]
  })
}

/** Whether a parsed TOML value is exactly `table`: the same settings with the same values. */
function sameTable(parsed: unknown, table: SourceTable): boolean {
  // A parsed table is compared by its entries, whatever prototype the parser gave it.
  return isPlainRecord(parsed) && isDeepStrictEqual({ ...parsed }, { ...table })
}

/** Parsed settings without their source: everything an edit of the source must keep. */
function withoutSource(text: string): Record<string, unknown> {
  const { source: _source, ...settings } = parse(text) as Record<string, unknown>
  return settings
}

/**
 * `text` with its `[source]` table replaced by `input`, and the settings the result parses to.
 * A file that writes its source another way (an inline table, dotted keys) is refused rather than
 * rewritten, and so is any result that is not exactly the requested table beside the unchanged
 * rest. Comments inside the replaced table go with it.
 * @throws {ConfigEditError} When the input is malformed or the file cannot be edited safely.
 * @throws {Error} What `parseFactoryConfig` refuses of the result, such as a source of a service
 * the file has no table for.
 */
function editedSource(text: string, input: unknown): { text: string; config: FactoryConfig } {
  const table = validatedSourceTable(input)
  const before = withoutSource(text)
  const split = splitTomlLines(text)
  const header = split.lines.findIndex((line) => sourceHeaderPattern.test(line))
  const body = declarations(table)
  if (header === -1) {
    if (parse(text).source !== undefined) {
      throw new ConfigEditError(
        "Write the source as a [source] table in .makina/factory.toml before changing it here.",
      )
    }
    // One blank line separates the appended table from earlier content.
    const insertAt = insertionBeforeTrailingBlanks(split.lines, split.lines.length)
    const separator = [""].slice(0, Math.min(insertAt, 1))
    spliceTomlLines(split, insertAt, 0, [...separator, "[source]", ...body])
  } else {
    // Blank lines before the next table stay where they are.
    const end = insertionBeforeTrailingBlanks(split.lines, tableBoundary(split.lines, header + 1))
    spliceTomlLines(split, header + 1, Math.max(0, end - header - 1), body)
  }
  const next = joinTomlLines(split)
  const config = parseFactoryConfig(next)
  if (!(sameTable(parse(next).source, table) && isDeepStrictEqual(withoutSource(next), before))) {
    throw new ConfigEditError("Cannot safely edit the [source] table of this factory.toml.")
  }
  return { text: next, config }
}

/** The kinds of source that read a service, each of which needs that service's table in the file. */
const SERVICE_KINDS = ["github", "gitlab", "azure", "jira"] as const

/** A source as a sentence names it: "a github source", "an azure source". */
function sourceNamed(kind: string): string {
  if (kind === "azure") {
    return "an azure source"
  }
  return `a ${kind} source`
}

/** A kind of source that reads a service. */
type ServiceKind = (typeof SERVICE_KINDS)[number]

/**
 * The service whose table a source edit needs and `text` lacks, or undefined when the edit needs
 * none or the file has it. An edit never writes such a table: it says where a token is sent.
 */
function missingServiceTable(text: string, input: unknown): ServiceKind | undefined {
  if (!isPlainRecord(input)) {
    return undefined
  }
  const kind = SERVICE_KINDS.find((candidate) => candidate === input.kind)
  if (kind === undefined || parse(text)[kind] !== undefined) {
    return undefined
  }
  return kind
}

/**
 * The table each service needs, as an example a person completes with their own values: the hosted
 * service's first, then what a server a company hosts itself takes.
 */
const SERVICE_TABLE_EXAMPLES: Readonly<Record<ServiceKind, readonly string[]>> = {
  jira: [
    "[jira]",
    'site = "https://your-site.atlassian.net"',
    'email_env = "JIRA_EMAIL"',
    'token_env = "JIRA_TOKEN"',
    "or, for a Jira Data Center site, which a company hosts itself:",
    "[jira]",
    'site = "https://jira.your-company.example"',
    'deployment = "datacenter"',
    'token_env = "JIRA_TOKEN"',
  ],
  github: [
    "[github]",
    'token_env = "GITHUB_TOKEN"',
    "and, only for a GitHub Enterprise Server, its API's address:",
    'api_url = "https://github.your-company.example/api/v3"',
  ],
  gitlab: [
    "[gitlab]",
    'token_env = "GITLAB_TOKEN"',
    "and, only for a GitLab a company hosts itself, its API's address:",
    'api_url = "https://gitlab.your-company.example/api/v4"',
  ],
  azure: [
    "[azure]",
    'token_env = "AZURE_DEVOPS_TOKEN"',
    "and, unless the delivery remote is on dev.azure.com, the collection, project and repository:",
    'api_url = "https://dev.azure.com/your-organization"',
    'project = "your-project"',
    'repository = "your-repository"',
    "or, for an Azure DevOps Server a company hosts itself, its collection's address:",
    'api_url = "https://azure.your-company.example/tfs/your-collection"',
  ],
}

/** The lines of the table `kind` needs, for a refusal that tells a person what to add. */
function serviceTableExample(kind: ServiceKind): string {
  return SERVICE_TABLE_EXAMPLES[kind].join("\n")
}

export type { ServiceKind, SourceTable }
export {
  editedSource,
  MAX_SOURCE_LABELS,
  MAX_SOURCE_TEXT_CHARACTERS,
  missingServiceTable,
  SOURCE_KEYS,
  serviceTableExample,
  sourceNamed,
}
