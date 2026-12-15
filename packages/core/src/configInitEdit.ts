/**
 * The edit of a factory.toml that `/makina-init` makes from its answers: the work source and the
 * table of the service it reads, how a finished plan is delivered, the land strategy, the
 * concurrency and the role models. Every other setting, comment and line ending is kept, and a
 * result that does not parse, or that changes anything these answers do not own, is refused and
 * never written. The answers are a person's own, given in a dialog or as flags to a command, never a
 * model's, which is why this may write the tables that say where a token is sent.
 */
import { isDeepStrictEqual } from "node:util"
import { parseFactoryConfig, parseToml } from "./config.ts"
import { applyConfigValues } from "./configEdit.ts"
import { ConfigEditError } from "./configEditValues.ts"
import {
  azureDeliveryAnswers,
  azureEntries,
  commaList,
  type InitSettingsContext,
  impliedForge,
  KEPT_SERVICE_SETTINGS,
  tokenEntry,
  withDelivery,
} from "./configInitDelivery.ts"
import { editedRoleModel } from "./configModelEdit.ts"
import { MODEL_ROLES } from "./configModels.ts"
import { editedSource, sourceNamed } from "./configSourceEdit.ts"
import { replacedTableKeeping, type TableEntries } from "./configTableEdit.ts"
import { answerFlag, type InitAnswerKey, type InitAnswers } from "./initAnswers.ts"
import { isPlainRecord } from "./record.ts"
import type { FactoryConfig } from "./types.ts"

/** The kinds of work source that read a tracker. */
const TRACKERS = ["github", "gitlab", "azure", "jira"] as const

/** What each work source takes besides the answers every one of them takes. */
const SOURCE_ANSWERS: Readonly<Record<string, readonly InitAnswerKey[]>> = {
  plans: [],
  github: ["approve", "labels", "assignee", "milestone", "token-env", "api-url", "repository"],
  gitlab: ["approve", "labels", "assignee", "milestone", "token-env", "api-url", "project"],
  azure: [
    "approve",
    "labels",
    "assignee",
    "milestone",
    "started",
    "done",
    "token-env",
    "api-url",
    "project",
    "repository",
    "reviewers",
  ],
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
  "azure",
  "jira",
  "delivery",
] as const

/** The answer's text, or a refusal that names its flag and what needs it. */
function required(answers: InitAnswers, key: InitAnswerKey, needing: string): string {
  const value = answers[key]
  if (value === undefined) {
    throw new ConfigEditError(`${answerFlag(key)} is needed for ${needing}`)
  }
  return value
}

/**
 * The answers about the work source, refused when one belongs to another source: an answer left
 * unread would leave a setting silently unset. The `[azure]` table's answers also belong to a
 * delivery to Azure DevOps.
 */
function checkSourceAnswers(answers: InitAnswers, context: InitSettingsContext): void {
  const source = answers.source ?? "plans"
  const sourceAnswers = SOURCE_ANSWERS[source]
  if (sourceAnswers === undefined) {
    throw new ConfigEditError(
      `${answerFlag("source")} must be plans, github, gitlab, azure or jira, not "${source}"`,
    )
  }
  let taken = sourceAnswers
  if (answers.delivery === "pull_request") {
    const forge = impliedForge(answers, context)
    if (forge === "azure") {
      taken = [...sourceAnswers, ...azureDeliveryAnswers(source)]
    } else if (
      (forge === "github" || forge === "gitlab") &&
      (source === "plans" || source === "jira")
    ) {
      taken = [...sourceAnswers, "api-url"]
    }
  }
  const misplaced = ALL_SOURCE_ANSWERS.find(
    (key) => answers[key] !== undefined && !taken.includes(key),
  )
  if (misplaced !== undefined) {
    throw new ConfigEditError(`${answerFlag(misplaced)} does not apply to ${sourceNamed(source)}`)
  }
}

/** The settings of the service table a tracker source reads. */
function serviceEntries(source: (typeof TRACKERS)[number], answers: InitAnswers): TableEntries {
  const needing = sourceNamed(source)
  const tokenEnv = required(answers, "token-env", needing)
  if (source === "github") {
    return [
      tokenEntry("github", tokenEnv),
      ["api_url", answers["api-url"]],
      ["repository", answers.repository],
    ]
  }
  if (source === "gitlab") {
    return [
      tokenEntry("gitlab", tokenEnv),
      ["api_url", answers["api-url"]],
      ["project", answers.project],
    ]
  }
  if (source === "azure") {
    return azureEntries(answers, tokenEnv)
  }
  return [
    ["site", required(answers, "site", needing)],
    ["deployment", answers.deployment],
    ["email_env", answers["email-env"]],
    tokenEntry("jira", tokenEnv),
  ]
}

/** The `[source]` table of a tracker, with the title condition `keptTitle` keeps. */
function sourceTable(
  source: string,
  answers: InitAnswers,
  existing: unknown,
): Record<string, string | string[]> {
  const table: Record<string, string | string[]> = {
    kind: source,
    approve: required(answers, "approve", `${sourceNamed(source)} (manual or automatic)`),
  }
  for (const key of ["jql", "assignee", "milestone", "started", "done"] as const) {
    const value = answers[key]
    if (value !== undefined) {
      table[key] = value
    }
  }
  if (answers.labels !== undefined) {
    table.labels = commaList(answers.labels)
  }
  return { ...table, ...keptTitle(existing, source) }
}

/** The title condition the file's source already has when it is this kind of source, since no answer states it. */
function keptTitle(existing: unknown, source: string): { title?: string } {
  if (isPlainRecord(existing) && existing.kind === source && typeof existing.title === "string") {
    return { title: existing.title }
  }
  return {}
}

/** `text` with its `[source]` table holding `table`, left as written when it already does. */
function withSourceTable(text: string, table: Record<string, string | string[]>): string {
  const written = parseToml(text).source
  if (isPlainRecord(written) && isDeepStrictEqual({ ...written }, table)) {
    return text
  }
  return editedSource(text, table).text
}

/** The parsed settings without what the answers own. */
function unownedSettings(text: string): Record<string, unknown> {
  const raw = { ...parseToml(text) }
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
        `${answerFlag("concurrency")} must be a whole number, not "${concurrency}"`,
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
  checkSourceAnswers(answers, context)
  const source = answers.source ?? "plans"
  const before = unownedSettings(text)
  let next = text
  const tracker = TRACKERS.find((candidate) => candidate === source)
  if (tracker !== undefined) {
    next = replacedTableKeeping(
      next,
      tracker,
      serviceEntries(tracker, answers),
      KEPT_SERVICE_SETTINGS[tracker],
    )
  }
  next = withDelivery(next, answers, context)
  const written = parseToml(next).source
  if (source !== "plans") {
    next = withSourceTable(next, sourceTable(source, answers, written))
  } else if (written !== undefined) {
    next = withSourceTable(next, { kind: "plans", ...keptTitle(written, source) })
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

export { editedInitSettings }
