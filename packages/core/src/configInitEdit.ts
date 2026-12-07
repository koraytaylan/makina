/**
 * The edit of a factory.toml that `/makina-init` makes from its answers: the work source and the
 * table of the service it reads, how a finished plan is delivered, the land strategy, the
 * concurrency and the role models. Every other setting, comment and line ending is kept, and a
 * result that does not parse, or that changes anything these answers do not own, is refused and
 * never written. The answers are a person's own, given in a dialog or as flags to a command, never a
 * model's, which is why this may write the tables that say where a token is sent.
 */
import { isDeepStrictEqual } from "node:util"
import { parse } from "smol-toml"
import { parseFactoryConfig } from "./config.ts"
import { applyConfigValues } from "./configEdit.ts"
import { ConfigEditError } from "./configEditValues.ts"
import { editedRoleModel } from "./configModelEdit.ts"
import { MODEL_ROLES } from "./configModels.ts"
import { editedSource } from "./configSourceEdit.ts"
import { replacedTable, type TableEntries } from "./configTableEdit.ts"
import type { InitAnswerKey, InitAnswers } from "./initAnswers.ts"
import type { FactoryConfig } from "./types.ts"

/** A forge makina delivers a request to, and a tracker it reads work from, spelt as its table. */
type Forge = "github" | "gitlab"

/** The kinds of work source that read a tracker. */
const TRACKERS = ["github", "gitlab", "jira"] as const

/** What each work source takes besides the answers every one of them takes. */
const SOURCE_ANSWERS: Readonly<Record<string, readonly InitAnswerKey[]>> = {
  plans: [],
  github: ["approve", "labels", "assignee", "milestone", "token-env", "api-url", "repository"],
  gitlab: ["approve", "labels", "assignee", "milestone", "token-env", "api-url", "project"],
  jira: ["approve", "jql", "started", "done", "site", "deployment", "email-env", "token-env"],
}

/** The answers that belong to a work source and are refused when no source takes them. */
const ALL_SOURCE_ANSWERS = [...new Set(Object.values(SOURCE_ANSWERS).flat())]

/** The top-level settings and tables these answers own; the rest of the file must come out unchanged. */
const OWNED_SETTINGS = [
  "land_strategy",
  "concurrency",
  "models",
  "source",
  "github",
  "gitlab",
  "jira",
  "delivery",
] as const

const DELIVERY_KINDS = ["local", "pull_request"] as const

/** What the settings were read from, which only the caller can know. */
interface InitSettingsContext {
  /** The forge the repository's remote is on, when its host names one. */
  readonly remoteForge?: Forge | undefined
}

function flag(key: InitAnswerKey): string {
  return `--${key}`
}

/** The answer's text, or a refusal that names its flag and what needs it. */
function required(answers: InitAnswers, key: InitAnswerKey, needing: string): string {
  const value = answers[key]
  if (value === undefined) {
    throw new ConfigEditError(`${flag(key)} is needed for ${needing}`)
  }
  return value
}

/** Labels given as one comma-separated text. */
function labelList(value: string): string[] {
  return value
    .split(",")
    .map((label) => label.trim())
    .filter((label) => label !== "")
}

/**
 * The answers about the work source, refused when one belongs to another source: an answer left
 * unread would leave a setting silently unset.
 */
function checkSourceAnswers(answers: InitAnswers): void {
  const source = answers.source ?? "plans"
  const taken = SOURCE_ANSWERS[source]
  if (taken === undefined) {
    throw new ConfigEditError(
      `${flag("source")} must be plans, github, gitlab or jira, not "${source}"`,
    )
  }
  const misplaced = ALL_SOURCE_ANSWERS.find(
    (key) => answers[key] !== undefined && !taken.includes(key),
  )
  if (misplaced !== undefined) {
    throw new ConfigEditError(`${flag(misplaced)} does not apply to a ${source} source`)
  }
}

/** The settings of the service table a tracker source reads. */
function serviceEntries(source: (typeof TRACKERS)[number], answers: InitAnswers): TableEntries {
  const needing = `a ${source} source`
  const tokenEnv = required(answers, "token-env", needing)
  if (source === "github") {
    return [
      ["token_env", tokenEnv],
      ["api_url", answers["api-url"]],
      ["repository", answers.repository],
    ]
  }
  if (source === "gitlab") {
    return [
      ["token_env", tokenEnv],
      ["api_url", answers["api-url"]],
      ["project", answers.project],
    ]
  }
  return [
    ["site", required(answers, "site", needing)],
    ["deployment", answers.deployment],
    ["email_env", answers["email-env"]],
    ["token_env", tokenEnv],
  ]
}

/** The `[source]` table of a tracker. */
function sourceTable(source: string, answers: InitAnswers): Record<string, string | string[]> {
  const table: Record<string, string | string[]> = {
    kind: source,
    approve: required(answers, "approve", `a ${source} source (manual or automatic)`),
  }
  for (const key of ["jql", "assignee", "milestone", "started", "done"] as const) {
    const value = answers[key]
    if (value !== undefined) {
      table[key] = value
    }
  }
  if (answers.labels !== undefined) {
    table.labels = labelList(answers.labels)
  }
  return table
}

/** The forge a pull or merge request goes to: the one named, the source's own, else the remote's host's. */
function deliveryForge(answers: InitAnswers, context: InitSettingsContext): Forge {
  const { forge: named, source } = answers
  if (named !== undefined) {
    if (named !== "github" && named !== "gitlab") {
      throw new ConfigEditError(`${flag("forge")} must be github or gitlab, not "${named}"`)
    }
    return named
  }
  if (source === "github" || source === "gitlab") {
    return source
  }
  if (context.remoteForge !== undefined) {
    return context.remoteForge
  }
  throw new ConfigEditError(
    `${flag("forge")} (github or gitlab) is needed to deliver a request: the remote's host names neither`,
  )
}

/** The draft setting an answer states, or undefined when none was given. */
function draftSetting({ draft }: InitAnswers): boolean | undefined {
  if (draft === undefined) {
    return undefined
  }
  if (draft !== "true" && draft !== "false") {
    throw new ConfigEditError(`${flag("draft")} must be true or false, not "${draft}"`)
  }
  return draft === "true"
}

/** `text` with the delivery table and the forge's service table that the answers call for. */
function withDelivery(text: string, answers: InitAnswers, context: InitSettingsContext): string {
  const kind = answers.delivery
  if (kind === undefined) {
    return text
  }
  if (!(DELIVERY_KINDS as readonly string[]).includes(kind)) {
    throw new ConfigEditError(`${flag("delivery")} must be local or pull_request, not "${kind}"`)
  }
  const hasTable = (parse(text) as Record<string, unknown>).delivery !== undefined
  if (kind === "local") {
    if (!hasTable) {
      return text
    }
    return replacedTable(text, "delivery", [["kind", "local"]])
  }
  const forge = deliveryForge(answers, context)
  let next = text
  const forgeToken = answers["forge-token-env"]
  if (answers.source === forge) {
    if (forgeToken !== undefined) {
      throw new ConfigEditError(
        `${flag("forge-token-env")} does not apply: the ${forge} source's token is used`,
      )
    }
  } else if (forgeToken !== undefined) {
    next = replacedTable(next, forge, [["token_env", forgeToken]])
  } else if ((parse(next) as Record<string, unknown>)[forge] === undefined) {
    throw new ConfigEditError(`${flag("forge-token-env")} is needed to deliver to ${forge}`)
  }
  return replacedTable(next, "delivery", [
    ["kind", "pull_request"],
    ["forge", forge],
    ["remote", answers.remote],
    ["draft", draftSetting(answers)],
  ])
}

/** The parsed settings without what the answers own. */
function unownedSettings(text: string): Record<string, unknown> {
  const raw = { ...(parse(text) as Record<string, unknown>) }
  for (const key of OWNED_SETTINGS) {
    delete raw[key]
  }
  return raw
}

/** The land strategy and concurrency the answers state, as the editor takes them. */
function topLevelValues(answers: InitAnswers): Record<string, string | number> {
  const values: Record<string, string | number> = {}
  const land = answers["land-strategy"]
  if (land !== undefined) {
    values.land_strategy = land
  }
  const { concurrency } = answers
  if (concurrency !== undefined) {
    const count = Number(concurrency)
    if (!Number.isInteger(count)) {
      throw new ConfigEditError(
        `${flag("concurrency")} must be a whole number, not "${concurrency}"`,
      )
    }
    values.concurrency = count
  }
  return values
}

/** `text` with each role model the answers state set, or removed for `inherit`. */
function withRoleModels(text: string, answers: InitAnswers): string {
  let next = text
  for (const role of MODEL_ROLES) {
    const model = answers[`${role}-model` as InitAnswerKey]
    if (model === "inherit") {
      next = editedRoleModel(next, role, null)
    } else if (model !== undefined) {
      next = editedRoleModel(next, role, model)
    }
  }
  return next
}

/**
 * `text` with what `answers` state written into it, and the settings the result parses to.
 * @throws {ConfigEditError} When an answer is missing, misplaced or malformed, or the file cannot be
 * edited safely.
 * @throws {Error} What `parseFactoryConfig` refuses of the result, such as an address that is not https.
 */
function editedInitSettings(
  text: string,
  answers: InitAnswers,
  context: InitSettingsContext = {},
): { text: string; config: FactoryConfig } {
  checkSourceAnswers(answers)
  const source = answers.source ?? "plans"
  const before = unownedSettings(text)
  let next = text
  if (source === "github" || source === "gitlab" || source === "jira") {
    next = replacedTable(next, source, serviceEntries(source, answers))
  }
  next = withDelivery(next, answers, context)
  if (source !== "plans") {
    next = editedSource(next, sourceTable(source, answers)).text
  } else if ((parse(next) as Record<string, unknown>).source !== undefined) {
    next = editedSource(next, { kind: "plans" }).text
  }
  const values = topLevelValues(answers)
  if (Object.keys(values).length > 0) {
    next = applyConfigValues(next, values)
  }
  next = withRoleModels(next, answers)
  const config = parseFactoryConfig(next)
  if (!isDeepStrictEqual(before, unownedSettings(next))) {
    throw new ConfigEditError(
      "Cannot safely edit this factory.toml without changing other settings.",
    )
  }
  return { text: next, config }
}

export type { InitSettingsContext }
export { editedInitSettings }
