/**
 * What a factory.toml already says, as the answers `/makina-init` would be given to write it again:
 * the defaults of a rerun, so what a person does not change is kept. Read from the file as written, so
 * a setting left to its default is not answered, and split into the part about where work comes from
 * and the part about how a plan is delivered, which a rerun may change one at a time.
 */
import { parse } from "smol-toml"
import {
  GH_LOGIN_ANSWER,
  type InitAnswerKey,
  type InitAnswers,
  KEYCHAIN_ANSWER,
} from "./initAnswers.ts"
import { isPlainRecord } from "./record.ts"

/** The part of the settings a rerun may change on its own. */
type InitSection = "source" | "delivery"

/** The sources whose own table holds the collection or repository a request may go to. */
const SOURCE_TABLE_KINDS = ["github", "gitlab", "azure"]

/** The answers about a source that no table of a service holds. */
const SOURCE_SETTING_KEYS = [
  "source",
  "approve",
  "labels",
  "assignee",
  "milestone",
  "jql",
  "started",
  "done",
] as const satisfies readonly InitAnswerKey[]

/** The answers that say how a plan is delivered, whatever the source. */
const DELIVERY_SETTING_KEYS = [
  "delivery",
  "forge",
  "forge-token-env",
  "remote",
  "draft",
] as const satisfies readonly InitAnswerKey[]

/** The answers that say where a Jira site is and how its account signs in. */
const JIRA_KEYS = ["site", "deployment", "email-env"] as const satisfies readonly InitAnswerKey[]

/** The answers that say where a repository or project is, which belong to the source that reads it and to a delivery otherwise. */
const LOCATION_KEYS = [
  "api-url",
  "repository",
  "project",
] as const satisfies readonly InitAnswerKey[]

/** What a delivery to Azure DevOps keeps in the `[azure]` table beside its token. */
const AZURE_DELIVERY_KEYS = [
  "api-url",
  "project",
  "repository",
  "reviewers",
] as const satisfies readonly InitAnswerKey[]

/** The top-level settings and models a rerun offers to change, apart from source and delivery. */
const OTHER_SETTING_KEYS = [
  "land-strategy",
  "concurrency",
  "architect-model",
  "developer-model",
  "reviewer-model",
] as const satisfies readonly InitAnswerKey[]

/** The setting of each service table that each answer is, as the file spells it. */
const SERVICE_SETTINGS: Readonly<Record<string, Readonly<Partial<Record<InitAnswerKey, string>>>>> =
  {
    github: { "token-env": "token_env", "api-url": "api_url", repository: "repository" },
    gitlab: { "token-env": "token_env", "api-url": "api_url", project: "project" },
    azure: {
      "token-env": "token_env",
      "api-url": "api_url",
      project: "project",
      repository: "repository",
      reviewers: "reviewers",
    },
    jira: {
      site: "site",
      deployment: "deployment",
      "email-env": "email_env",
      "token-env": "token_env",
    },
  }

/** A setting's text, or a list of texts joined by commas, or undefined when it is neither. */
function textOf(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value)
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value.join(",")
  }
  return undefined
}

/** The token answer of a table that takes its token from the `gh` login or the keychain, in place of a variable. */
const TOKEN_SOURCE_ANSWERS: Readonly<Record<string, string>> = {
  gh: GH_LOGIN_ANSWER,
  keychain: KEYCHAIN_ANSWER,
}

/** What a service table that takes its token from a login or the keychain gives as its token answer. */
function tokenSourceAnswers(table: unknown): Partial<Record<InitAnswerKey, string>> {
  if (isPlainRecord(table) && typeof table.token_source === "string") {
    const answer = TOKEN_SOURCE_ANSWERS[table.token_source]
    if (answer !== undefined) {
      return { "token-env": answer }
    }
  }
  return {}
}

/** Each of `settings` the table holds, as the answer that names it. */
function answersOfTable(
  table: unknown,
  settings: Readonly<Partial<Record<InitAnswerKey, string>>>,
): Partial<Record<InitAnswerKey, string>> {
  const answers: Partial<Record<InitAnswerKey, string>> = {}
  if (!isPlainRecord(table)) {
    return answers
  }
  for (const [key, setting] of Object.entries(settings) as [InitAnswerKey, string][]) {
    const value = textOf(table[setting])
    if (value !== undefined) {
      answers[key] = value
    }
  }
  return answers
}

/** The answers the `[source]` table gives, `plans` when there is none. */
function sourceAnswers(raw: Record<string, unknown>): Partial<Record<InitAnswerKey, string>> {
  let kind: string | undefined
  if (isPlainRecord(raw.source)) {
    kind = textOf(raw.source.kind)
  }
  if (kind === undefined || kind === "plans") {
    return { source: "plans" }
  }
  const answers = answersOfTable(raw.source, {
    approve: "approve",
    labels: "labels",
    assignee: "assignee",
    milestone: "milestone",
    jql: "jql",
    started: "started",
    done: "done",
  })
  return {
    ...answers,
    ...answersOfTable(raw[kind], SERVICE_SETTINGS[kind] ?? {}),
    ...tokenSourceAnswers(raw[kind]),
    source: kind,
  }
}

/**
 * The answers of the delivery: a local landing, or the request's forge, remote and draft, with the
 * forge's own table when the source does not use it. A forge the source does not read also gives
 * its location and reviewers, which the delivery alone then holds.
 */
function deliveryAnswers(
  raw: Record<string, unknown>,
  source: string,
): Partial<Record<InitAnswerKey, string>> {
  const table = raw.delivery
  if (!(isPlainRecord(table) && table.kind === "pull_request")) {
    return { delivery: "local" }
  }
  const answers: Partial<Record<InitAnswerKey, string>> = {
    delivery: "pull_request",
    ...answersOfTable(table, { forge: "forge", remote: "remote", draft: "draft" }),
  }
  const forge = answers.forge ?? SOURCE_TABLE_KINDS.find((kind) => raw[kind] !== undefined)
  if (forge === undefined) {
    return answers
  }
  answers.forge ??= forge
  if (forge !== source) {
    Object.assign(answers, forgeTableAnswers(raw, forge, source))
  }
  return answers
}

/**
 * The answers of the table of a forge the source does not read: its token, and for Azure DevOps its
 * location and reviewers, except beside a GitHub or GitLab source, whose own location answers they
 * would be mistaken for, so only the reviewers are the delivery's.
 */
function forgeTableAnswers(
  raw: Record<string, unknown>,
  forge: string,
  source: string,
): Partial<Record<InitAnswerKey, string>> {
  const own = {
    ...answersOfTable(raw[forge], SERVICE_SETTINGS[forge] ?? {}),
    ...tokenSourceAnswers(raw[forge]),
  }
  const answers: Partial<Record<InitAnswerKey, string>> = {}
  if (own["token-env"] !== undefined) {
    answers["forge-token-env"] = own["token-env"]
  }
  if (forge !== "azure") {
    return answers
  }
  for (const key of AZURE_DELIVERY_KEYS) {
    const value = own[key]
    if (value !== undefined && (key === "reviewers" || !SOURCE_TABLE_KINDS.includes(source))) {
      answers[key] = value
    }
  }
  return answers
}

/** The land strategy, concurrency and role models the file states. */
function otherAnswers(raw: Record<string, unknown>): Partial<Record<InitAnswerKey, string>> {
  const answers = answersOfTable(raw, {
    "land-strategy": "land_strategy",
    concurrency: "concurrency",
  })
  const models = answersOfTable(raw.models, {
    "architect-model": "architect",
    "developer-model": "developer",
    "reviewer-model": "reviewer",
  })
  return { ...answers, ...models }
}

/** Every answer without the ones that are undefined. */
function defined(answers: Partial<Record<InitAnswerKey, string | undefined>>): InitAnswers {
  const kept: Partial<Record<InitAnswerKey, string>> = {}
  for (const [key, value] of Object.entries(answers) as [InitAnswerKey, string | undefined][]) {
    if (value !== undefined) {
      kept[key] = value
    }
  }
  return kept
}

/** What the settings text already states, as answers; nothing for a file that states no source or delivery. */
function currentAnswers(text: string): InitAnswers {
  const raw = parse(text) as Record<string, unknown>
  const source = sourceAnswers(raw)
  return defined({
    ...source,
    ...deliveryAnswers(raw, source.source ?? "plans"),
    ...otherAnswers(raw),
  })
}

/** Whether the file already sets work or delivery up, so a rerun has something to keep or change. */
function isConfigured(current: InitAnswers): boolean {
  return current.source !== "plans" || current.delivery !== "local"
}

/**
 * Which part of the settings owns an answer once `source` is the work's source. The location and
 * reviewers of a service belong to the source that reads that service, and to the delivery
 * otherwise; an Azure DevOps repository is only ever a request's.
 */
function sectionOf(key: InitAnswerKey, source: string): InitSection | undefined {
  if ((SOURCE_SETTING_KEYS as readonly string[]).includes(key) || key === "token-env") {
    return "source"
  }
  if ((DELIVERY_SETTING_KEYS as readonly string[]).includes(key) || key === "reviewers") {
    return "delivery"
  }
  if ((JIRA_KEYS as readonly string[]).includes(key)) {
    return "source"
  }
  if (!(LOCATION_KEYS as readonly string[]).includes(key)) {
    return undefined
  }
  if (!SOURCE_TABLE_KINDS.includes(source) || (key === "repository" && source === "azure")) {
    return "delivery"
  }
  return "source"
}

/**
 * The answers of `current` that belong to `section` when `source` is the work's source: what a rerun
 * keeps when that part is not changed. A forge token is not carried for a delivery to the source's
 * own forge, which uses the source's token.
 */
function carriedAnswers(current: InitAnswers, section: InitSection, source: string): InitAnswers {
  const carried: Partial<Record<InitAnswerKey, string>> = {}
  const ownToken = current.forge === source
  for (const [key, value] of Object.entries(current) as [InitAnswerKey, string][]) {
    if (sectionOf(key, source) === section && !(ownToken && key === "forge-token-env")) {
      carried[key] = value
    }
  }
  return carried
}

/** The answers that are neither the source's nor the delivery's: the land strategy, concurrency and role models. */
function otherCurrentAnswers(current: InitAnswers): InitAnswers {
  const carried: Partial<Record<InitAnswerKey, string>> = {}
  for (const key of OTHER_SETTING_KEYS) {
    const value = current[key]
    if (value !== undefined) {
      carried[key] = value
    }
  }
  return carried
}

export type { InitSection }
export { carriedAnswers, currentAnswers, isConfigured, otherCurrentAnswers, sectionOf }
