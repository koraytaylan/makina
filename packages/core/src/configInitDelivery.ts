/**
 * The part of the `/makina-init` settings edit that delivers a finished plan as a request: the forge
 * it goes to, the delivery table, and the `[azure]` table, which a work source and a delivery fill
 * alike. Every refusal names the flag that caused it.
 */
import { parse } from "smol-toml"
import { ConfigEditError } from "./configEditValues.ts"
import { replacedTableKeeping, type TableEntries } from "./configTableEdit.ts"
import {
  answerFlag,
  GH_LOGIN_ANSWER,
  type InitAnswerKey,
  type InitAnswers,
  KEYCHAIN_ANSWER,
} from "./initAnswers.ts"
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

/** What the table of a delivery's forge holds that the delivery's answers do not state: its address, version and repository. */
const KEPT_FORGE_SETTINGS: Readonly<Record<ForgeKind, readonly string[]>> = {
  github: ["api_url", "api_version", "repository"],
  gitlab: ["api_url", "project"],
  azure: [],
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

/** The settings of the table of the forge a request is delivered to, whose token the answers name. */
function forgeEntries(forge: ForgeKind, tokenEnv: string, answers: InitAnswers): TableEntries {
  if (forge !== "azure") {
    return [tokenEntry(forge, tokenEnv)]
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

/** `text` with the delivery table and the forge's service table that the answers call for. */
function withDelivery(text: string, answers: InitAnswers, context: InitSettingsContext): string {
  const kind = answers.delivery
  if (kind === undefined) {
    return text
  }
  if (!(DELIVERY_KINDS as readonly string[]).includes(kind)) {
    throw new ConfigEditError(
      `${answerFlag("delivery")} must be local or pull_request, not "${kind}"`,
    )
  }
  const hasTable = (parse(text) as Record<string, unknown>).delivery !== undefined
  if (kind === "local") {
    if (!hasTable) {
      return text
    }
    return replacedTableKeeping(text, "delivery", [["kind", "local"]], [])
  }
  const forge = deliveryForge(answers, context)
  let next = text
  const forgeToken = answers["forge-token-env"]
  if (answers.source === forge) {
    if (forgeToken !== undefined) {
      throw new ConfigEditError(
        `${answerFlag("forge-token-env")} does not apply: the ${forge} source's token is used`,
      )
    }
  } else if (forgeToken !== undefined) {
    next = replacedTableKeeping(
      next,
      forge,
      forgeEntries(forge, forgeToken, answers),
      KEPT_FORGE_SETTINGS[forge],
    )
  } else if (forge === "azure" && fillsAzureTable(answers)) {
    throw new ConfigEditError(
      `${answerFlag("forge-token-env")} is needed to deliver to azure, whose table the answers about its location and reviewers fill`,
    )
  } else if ((parse(next) as Record<string, unknown>)[forge] === undefined) {
    throw new ConfigEditError(`${answerFlag("forge-token-env")} is needed to deliver to ${forge}`)
  }
  return replacedTableKeeping(
    next,
    "delivery",
    [
      ["kind", "pull_request"],
      ["forge", forge],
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
  KEPT_SERVICE_SETTINGS,
  tokenEntry,
  withDelivery,
}
