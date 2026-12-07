import {
  environmentName,
  nonBlankText,
  refuseUnknownKeys,
  serviceUrl,
  tableValue,
} from "./configTable.ts"
import {
  type AzureSettings,
  type FactoryConfig,
  GITHUB_API_VERSIONS,
  type GithubApiVersion,
  type GithubSettings,
  type GitlabSettings,
  JIRA_DEPLOYMENTS,
  type JiraSettings,
} from "./types.ts"

/** The keys each service table takes, in the order the refusal lists them. */
const GITHUB_KEYS = ["token_env", "token_source", "api_url", "api_version", "repository"] as const
const GITLAB_KEYS = ["token_env", "token_source", "api_url", "project"] as const
const AZURE_KEYS = [
  "token_env",
  "token_source",
  "api_url",
  "project",
  "repository",
  "reviewers",
] as const
const JIRA_KEYS = ["site", "deployment", "email_env", "token_env", "token_source"] as const

/** Where GitHub's API is when the file names no other, as GitHub Enterprise would. */
const DEFAULT_GITHUB_API_URL = "https://api.github.com"

/** Where GitLab's API is when the file names no other, as a self-managed GitLab would. */
const DEFAULT_GITLAB_API_URL = "https://gitlab.com/api/v4"

/** Most people `azure.reviewers` names, so a settings file cannot grow a feedback read without bound. */
const MAX_AZURE_REVIEWERS = 50

/** A GitHub repository: an owner and a name, with no whitespace. */
const GITHUB_REPOSITORY = /^[^/\s]+\/[^/\s]+$/u

/** A GitLab project: a path of a group, any subgroups and a name, with no whitespace. */
const GITLAB_PROJECT = /^[^/\s]+(?:\/[^/\s]+)+$/u

/** Read `[github]`, `[gitlab]`, `[azure]` and `[jira]` into `config`, each when the file has it. */
function applyServices(raw: Record<string, unknown>, config: FactoryConfig): void {
  const github = parseGithub(raw.github)
  if (github !== undefined) {
    config.github = github
  }
  const gitlab = parseGitlab(raw.gitlab)
  if (gitlab !== undefined) {
    config.gitlab = gitlab
  }
  const azure = parseAzure(raw.azure)
  if (azure !== undefined) {
    config.azure = azure
  }
  const jira = parseJira(raw.jira)
  if (jira !== undefined) {
    config.jira = jira
  }
}

function parseGithub(value: unknown): GithubSettings | undefined {
  const table = tableValue(value, "github")
  if (table === undefined) {
    return undefined
  }
  refuseUnknownKeys(table, "github", GITHUB_KEYS)
  const settings: GithubSettings = {
    ...tokenOf(table, "github", ["gh", "keychain"]),
    apiUrl: serviceUrl(table.api_url, "github.api_url", DEFAULT_GITHUB_API_URL),
  }
  const apiVersion = githubApiVersion(table.api_version)
  if (apiVersion !== undefined) {
    settings.apiVersion = apiVersion
  }
  if (table.repository !== undefined) {
    settings.repository = shapedPath(
      table.repository,
      GITHUB_REPOSITORY,
      "github.repository must be owner/name",
    )
  }
  return settings
}

/**
 * Where a service's token comes from: `token_source` names the keychain (or for GitHub the `gh` login), else
 * `token_env` names the environment variable that holds it. The two never appear together, so a
 * setting left unread cannot make a person think a token comes from where it does not.
 */
function tokenOf<Source extends "gh" | "keychain">(
  table: Record<string, unknown>,
  service: string,
  sources: readonly Source[],
): { tokenEnv: string } | { tokenSource: Source } {
  if (table.token_source === undefined) {
    return { tokenEnv: environmentName(table.token_env, `${service}.token_env`, "token") }
  }
  const tokenSource = sources.find((candidate) => candidate === table.token_source)
  if (tokenSource === undefined) {
    const named = sources.map((candidate) => `'${candidate}'`).join(" or ")
    throw new Error(
      `factory.toml: ${service}.token_source must be ${named}, or left out to use token_env`,
    )
  }
  if (table.token_env !== undefined) {
    throw new Error(
      `factory.toml: ${service}.token_source and ${service}.token_env are two ways to give the token; set only one`,
    )
  }
  return { tokenSource }
}

/**
 * The REST API version the file names, or undefined when it names none and the server's own default
 * applies (`defaultGithubApiVersion`). Only a version whose replies makina reads is accepted.
 */
function githubApiVersion(value: unknown): GithubApiVersion | undefined {
  if (value === undefined) {
    return undefined
  }
  const version = GITHUB_API_VERSIONS.find((candidate) => candidate === value)
  if (version === undefined) {
    const known = GITHUB_API_VERSIONS.map((candidate) => `'${candidate}'`).join(" or ")
    throw new Error(`factory.toml: github.api_version must be ${known}`)
  }
  return version
}

function parseGitlab(value: unknown): GitlabSettings | undefined {
  const table = tableValue(value, "gitlab")
  if (table === undefined) {
    return undefined
  }
  refuseUnknownKeys(table, "gitlab", GITLAB_KEYS)
  const settings: GitlabSettings = {
    ...tokenOf(table, "gitlab", ["keychain"]),
    apiUrl: serviceUrl(table.api_url, "gitlab.api_url", DEFAULT_GITLAB_API_URL),
  }
  if (table.project !== undefined) {
    settings.project = shapedPath(
      table.project,
      GITLAB_PROJECT,
      "gitlab.project must be a path of two or more names, such as group/name",
    )
  }
  return settings
}

function parseAzure(value: unknown): AzureSettings | undefined {
  const table = tableValue(value, "azure")
  if (table === undefined) {
    return undefined
  }
  refuseUnknownKeys(table, "azure", AZURE_KEYS)
  const settings: AzureSettings = {
    ...tokenOf(table, "azure", ["keychain"]),
    reviewers: azureReviewers(table.reviewers),
  }
  if (table.api_url !== undefined) {
    settings.apiUrl = serviceUrl(table.api_url, "azure.api_url")
  }
  if (table.project !== undefined) {
    settings.project = azureName(table.project, "azure.project")
  }
  if (table.repository !== undefined) {
    settings.repository = azureName(table.repository, "azure.repository")
  }
  return settings
}

/** A project or repository name: one non-blank name, which is a single path segment and so holds no slash. */
function azureName(value: unknown, setting: string): string {
  const name = nonBlankText(value, setting)
  if (name.includes("/") || name.trim() !== name) {
    throw new Error(
      `factory.toml: ${setting} must be one name, without a slash or surrounding spaces`,
    )
  }
  return name
}

/** The sign-in names whose comments are feedback: a list of non-blank texts, none repeated and none empty. */
function azureReviewers(value: unknown): string[] {
  if (value === undefined) {
    return []
  }
  if (!Array.isArray(value) || value.length > MAX_AZURE_REVIEWERS) {
    throw new Error(
      `factory.toml: azure.reviewers must be a list of at most ${MAX_AZURE_REVIEWERS} sign-in names`,
    )
  }
  const names = value.map((entry: unknown) => nonBlankText(entry, "azure.reviewers").trim())
  return [...new Set(names)]
}

function parseJira(value: unknown): JiraSettings | undefined {
  const table = tableValue(value, "jira")
  if (table === undefined) {
    return undefined
  }
  refuseUnknownKeys(table, "jira", JIRA_KEYS)
  const deployment = jiraDeployment(table.deployment)
  const settings: JiraSettings = {
    site: serviceUrl(table.site, "jira.site"),
    deployment,
    ...tokenOf(table, "jira", ["keychain"]),
  }
  const emailEnv = jiraEmailEnv(table.email_env, deployment, table.deployment !== undefined)
  if (emailEnv !== undefined) {
    settings.emailEnv = emailEnv
  }
  return settings
}

function jiraDeployment(value: unknown): JiraSettings["deployment"] {
  if (value === undefined) {
    return "cloud"
  }
  const deployment = JIRA_DEPLOYMENTS.find((candidate) => candidate === value)
  if (deployment === undefined) {
    throw new Error("factory.toml: jira.deployment must be 'cloud' or 'datacenter'")
  }
  return deployment
}

/**
 * The variable that holds the account's email: Jira Cloud signs in with it and the token, and Data
 * Center takes the token alone, so a name given there would be silently ignored and is refused. A
 * table that names no deployment is Cloud's, so its refusal says what a site a company hosts takes.
 */
function jiraEmailEnv(
  value: unknown,
  deployment: JiraSettings["deployment"],
  named: boolean,
): string | undefined {
  if (deployment === "datacenter") {
    if (value !== undefined) {
      throw new Error(
        "factory.toml: jira.email_env is not used when jira.deployment is 'datacenter'; remove it",
      )
    }
    return undefined
  }
  if (value === undefined && !named) {
    throw new Error(
      "factory.toml: jira.email_env is required when jira.deployment is 'cloud', which it is when not set; a Jira Data Center site, which you host yourself, takes jira.deployment = 'datacenter' and its personal access token alone",
    )
  }
  if (value === undefined) {
    throw new Error("factory.toml: jira.email_env is required when jira.deployment is 'cloud'")
  }
  return environmentName(value, "jira.email_env", "address")
}

function shapedPath(value: unknown, shape: RegExp, refusal: string): string {
  if (typeof value !== "string" || !shape.test(value)) {
    throw new Error(`factory.toml: ${refusal}`)
  }
  return value
}

export { applyServices }
