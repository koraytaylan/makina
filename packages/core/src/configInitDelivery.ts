/**
 * The part of the `/makina-init` settings edit that delivers a finished plan as a request: the forge
 * it goes to, the delivery table, and the `[azure]` table, which a work source and a delivery fill
 * alike. Every refusal names the flag that caused it.
 */
import { parseToml } from "./config.ts"
import { ConfigEditError } from "./configEditValues.ts"
import { replacedTableKeeping, type TableEntries } from "./configTableEdit.ts"
import {
  answerFlag,
  GH_LOGIN_ANSWER,
  type InitAnswerKey,
  type InitAnswers,
  KEYCHAIN_ANSWER,
} from "./initAnswers.ts"
import { isPlainRecord } from "./record.ts"
import { FORGE_KINDS, type ForgeKind } from "./types.ts"

/** The answers that fill the `[azure]` table beside its token: the collection, the project, the repository and who reviews. */
const AZURE_LOCATION_ANSWERS = ["api-url", "project", "repository", "reviewers"] as const

/** The answers of a source whose own table the answers about Azure DevOps' location would also name. */
const SOURCES_SHARING_LOCATION = ["github", "gitlab"]

const DELIVERY_KINDS = ["local", "pull_request"] as const

/** What a source's service table holds that no answer states, and a rerun must not lose: the REST API version a GitHub request asks for. */
const KEPT_SERVICE_SETTINGS: Readonly<Record<ForgeKind | "jira", readonly string[]>> = {
  github: ["api_version"],
  gitlab: [],
  azure: [],
  jira: [],
}

/** What the table of a GitHub or GitLab delivery's forge holds that the delivery's answers do not state: its API version and repository or project. */
const KEPT_FORGE_SETTINGS: Readonly<Record<Exclude<ForgeKind, "azure">, readonly string[]>> = {
  github: ["api_version", "repository"],
  gitlab: ["project"],
}

/** The `[azure]` setting each answer about its location and reviewers is. */
const AZURE_LOCATION_SETTINGS: Readonly<Record<(typeof AZURE_LOCATION_ANSWERS)[number], string>> = {
  "api-url": "api_url",
  project: "project",
  repository: "repository",
  reviewers: "reviewers",
}

/** What the settings were read from, which only the caller can know. */
interface InitSettingsContext {
  /** The forge the repository's remote is on, when its host names one. */
  readonly remoteForge?: ForgeKind | undefined
}

/** Labels, or sign-in names, given as one comma-separated text. */
function commaList(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
}

/**
 * The forge a pull or merge request goes to: the one named, the source's own, else the remote's host's;
 * undefined when none of them names one.
 * @throws {ConfigEditError} When the forge named is not one makina delivers to.
 */
function impliedForge(answers: InitAnswers, context: InitSettingsContext): ForgeKind | undefined {
  const { forge: named, source } = answers
  if (named !== undefined) {
    const forge = FORGE_KINDS.find((candidate) => candidate === named)
    if (forge === undefined) {
      throw new ConfigEditError(
        `${answerFlag("forge")} must be github, gitlab or azure, not "${named}"`,
      )
    }
    return forge
  }
  return FORGE_KINDS.find((candidate) => candidate === source) ?? context.remoteForge
}

/** Whether the answers deliver a request to Azure DevOps, whose table a delivery then fills as a source's would. */
function deliversToAzure(answers: InitAnswers, context: InitSettingsContext): boolean {
  return answers.delivery === "pull_request" && impliedForge(answers, context) === "azure"
}

/** The settings of the `[azure]` table: the collection, project and repository only when stated, and who reviews. */
function azureEntries(answers: InitAnswers, tokenEnv: string): TableEntries {
  const { reviewers } = answers
  let names: string[] | undefined
  if (reviewers !== undefined) {
    names = commaList(reviewers)
  }
  return [
    tokenEntry("azure", tokenEnv),
    ["api_url", answers["api-url"]],
    ["project", answers.project],
    ["repository", answers.repository],
    ["reviewers", names],
  ]
}

/**
 * The forge a pull or merge request goes to.
 * @throws {ConfigEditError} When none is named, the source's own or the remote's host's.
 */
function deliveryForge(answers: InitAnswers, context: InitSettingsContext): ForgeKind {
  const forge = impliedForge(answers, context)
  if (forge === undefined) {
    throw new ConfigEditError(
      `${answerFlag("forge")} (github, gitlab or azure) is needed to deliver a request: the remote's host names none`,
    )
  }
  return forge
}

/** The draft setting an answer states, or undefined when none was given. */
function draftSetting({ draft }: InitAnswers): boolean | undefined {
  if (draft === undefined) {
    return undefined
  }
  if (draft !== "true" && draft !== "false") {
    throw new ConfigEditError(`${answerFlag("draft")} must be true or false, not "${draft}"`)
  }
  return draft === "true"
}

/** The setting that gives a service's token: the keychain, or for GitHub the `gh` login, when the answer says so, else the variable it names. */
function tokenEntry(service: ForgeKind | "jira", answer: string): [string, string] {
  if (answer === KEYCHAIN_ANSWER || (service === "github" && answer === GH_LOGIN_ANSWER)) {
    return ["token_source", answer]
  }
  return ["token_env", answer]
}

/** What the table of a delivery's forge keeps that the delivery's answers beside `source` do not state. */
function keptForgeSettings(forge: ForgeKind, source: string): readonly string[] {
  if (forge !== "azure") {
    return KEPT_FORGE_SETTINGS[forge]
  }
  const stated: readonly string[] = azureDeliveryAnswers(source)
  return AZURE_LOCATION_ANSWERS.filter((key) => !stated.includes(key)).map(
    (key) => AZURE_LOCATION_SETTINGS[key],
  )
}

/** The API URL stated for a GitHub or GitLab delivery forge, reading `--forge-api-url` first or `--api-url` when no tracker claims it. */
function forgeApiUrl(answers: InitAnswers, source: string): string | undefined {
  if (answers["forge-api-url"] !== undefined) {
    return answers["forge-api-url"]
  }
  if (source === "plans" || source === "jira") {
    return answers["api-url"]
  }
  return undefined
}

/** The settings of the table of the forge a request is delivered to, whose token the answers name. */
function forgeEntries(forge: ForgeKind, tokenEnv: string, answers: InitAnswers): TableEntries {
  if (forge !== "azure") {
    return [
      tokenEntry(forge, tokenEnv),
      ["api_url", forgeApiUrl(answers, answers.source ?? "plans")],
    ]
  }
  const own: Partial<Record<InitAnswerKey, string>> = {}
  for (const key of azureDeliveryAnswers(answers.source ?? "plans")) {
    own[key] = answers[key]
  }
  return azureEntries(own, tokenEnv)
}

/**
 * The answers a delivery to Azure DevOps reads for its table beside a source's own: its location and
 * reviewers, except beside a GitHub or GitLab source, whose `--api-url`, `--repository` and
 * `--project` already mean that source's own address, so only the reviewers are the delivery's.
 */
function azureDeliveryAnswers(source: string): readonly InitAnswerKey[] {
  if (SOURCES_SHARING_LOCATION.includes(source)) {
    return ["reviewers"]
  }
  return AZURE_LOCATION_ANSWERS
}

/** Whether an answer fills the `[azure]` table of a delivery besides its token. */
function fillsAzureTable(answers: InitAnswers): boolean {
  return azureDeliveryAnswers(answers.source ?? "plans").some((key) => answers[key] !== undefined)
}

/** The answers only a delivery as a request reads. */
const REQUEST_ANSWERS = ["forge", "forge-token-env", "forge-api-url", "remote", "draft"] as const

/**
 * The forge the delivery table names: none when the table already names none and no answer does, so the
 * remote's host still names it, else the forge the request goes to.
 */
function namedForge(
  written: unknown,
  answers: InitAnswers,
  forge: ForgeKind,
): ForgeKind | undefined {
  if (
    answers.forge === undefined &&
    isPlainRecord(written) &&
    written.kind === "pull_request" &&
    written.forge === undefined
  ) {
    return undefined
  }
  return forge
}

/**
 * `text` with a local delivery, or as it is when the answers state none or the file has no delivery
 * table, which is a local delivery.
 * @throws {ConfigEditError} When an answer only a request reads is given, where it would be left unread.
 */
function withLocalDelivery(text: string, answers: InitAnswers, written: unknown): string {
  const unread = REQUEST_ANSWERS.find((key) => answers[key] !== undefined)
  if (unread !== undefined) {
    throw new ConfigEditError(
      `${answerFlag(unread)} applies only to a delivery as a request (${answerFlag("delivery")} pull_request)`,
    )
  }
  if (answers.delivery === undefined || written === undefined) {
    return text
  }
  return replacedTableKeeping(text, "delivery", [["kind", "local"]], [])
}

function withForgeTable(text: string, forge: ForgeKind, answers: InitAnswers): string {
  const forgeToken = answers["forge-token-env"]
  if (answers.source === forge) {
    if (forgeToken !== undefined) {
      throw new ConfigEditError(
        `${answerFlag("forge-token-env")} does not apply: the ${forge} source's token is used`,
      )
    }
    if (answers["forge-api-url"] !== undefined) {
      throw new ConfigEditError(
        `${answerFlag("forge-api-url")} does not apply: the ${forge} source's address is used`,
      )
    }
    return text
  }
  if (forge === "azure" && answers["forge-api-url"] !== undefined) {
    throw new ConfigEditError(
      `${answerFlag("forge-api-url")} applies only to github or gitlab delivery; use ${answerFlag("api-url")} for azure`,
    )
  }
  if (forgeToken !== undefined) {
    return replacedTableKeeping(
      text,
      forge,
      forgeEntries(forge, forgeToken, answers),
      keptForgeSettings(forge, answers.source ?? "plans"),
    )
  }
  if (forge === "azure" && fillsAzureTable(answers)) {
    throw new ConfigEditError(
      `${answerFlag("forge-token-env")} is needed to deliver to azure, whose table the answers about its location and reviewers fill`,
    )
  }
  if (forgeApiUrl(answers, answers.source ?? "plans") !== undefined) {
    throw new ConfigEditError(`${answerFlag("forge-token-env")} is needed to deliver to ${forge}`)
  }
  if (parseToml(text)[forge] === undefined) {
    throw new ConfigEditError(`${answerFlag("forge-token-env")} is needed to deliver to ${forge}`)
  }
  return text
}

/**
 * `text` with the delivery table and the forge's service table that the answers call for.
 * @throws {ConfigEditError} When an answer is malformed, or one only a request reads is given for a local delivery,
 * where it would be left unread.
 */
function withDelivery(text: string, answers: InitAnswers, context: InitSettingsContext): string {
  const kind = answers.delivery
  if (kind !== undefined && !(DELIVERY_KINDS as readonly string[]).includes(kind)) {
    throw new ConfigEditError(
      `${answerFlag("delivery")} must be local or pull_request, not "${kind}"`,
    )
  }
  const written = parseToml(text).delivery
  if (kind !== "pull_request") {
    return withLocalDelivery(text, answers, written)
  }
  const forge = deliveryForge(answers, context)
  const next = withForgeTable(text, forge, answers)
  return replacedTableKeeping(
    next,
    "delivery",
    [
      ["kind", "pull_request"],
      ["forge", namedForge(written, answers, forge)],
      ["remote", answers.remote],
      ["draft", draftSetting(answers)],
    ],
    [],
  )
}

export type { InitSettingsContext }
export {
  azureDeliveryAnswers,
  azureEntries,
  commaList,
  deliversToAzure,
  impliedForge,
  KEPT_SERVICE_SETTINGS,
  tokenEntry,
  withDelivery,
}
