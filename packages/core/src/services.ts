/**
 * Builds the forge and the work source the factory settings name: the one place a service's token
 * is read, from the environment or for GitHub from the `gh` login, and a repository is read from a
 * Git remote.
 */
import { asRefusal } from "./errorMessage.ts"
import type { Forge } from "./forge.ts"
import { githubForge } from "./forgeGithub.ts"
import { gitlabForge } from "./forgeGitlab.ts"
import { remoteFetchUrl, remotePushUrl } from "./gitRemote.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import type { HttpLimits } from "./httpClient.ts"
import type { KeychainPorts } from "./keychainToken.ts"
import { forgeOfHost, parseRemoteUrl, type RemoteRepository } from "./remoteRepository.ts"
import { configuredToken, tokenAccess } from "./serviceCredential.ts"
import { azureDeliveryForge, azureWorkSource } from "./servicesAzure.ts"
import { serviceToken } from "./serviceToken.ts"
import { githubSource } from "./sourceGithub.ts"
import { gitlabSource } from "./sourceGitlab.ts"
import { type JiraSourceSettings, jiraSource } from "./sourceJira.ts"
import type { FactoryConfig, ForgeKind, JiraSettings, SourceSettings } from "./types.ts"
import type { WorkSource } from "./workSource.ts"

/** The remote a GitHub, GitLab or Azure DevOps source reads its repository from when delivery names none. */
const DEFAULT_REMOTE = "origin"

/** What each forge is called in a refusal. */
const FORGE_NAMES: Readonly<Record<ForgeKind, string>> = {
  github: "GitHub",
  gitlab: "GitLab",
  azure: "Azure DevOps",
}

/** What each forge's settings call the repository it hosts. */
const REPOSITORY_SETTINGS: Readonly<Record<ForgeKind, string>> = {
  github: "github.repository",
  gitlab: "gitlab.project",
  azure: "azure.repository",
}

/** The forge a finished plan is delivered to, and the remote its branch travels over. */
interface DeliveryService {
  readonly kind: ForgeKind
  readonly forge: Forge
  /** The URL the plan's head is pushed to; it may embed a credential, so it is never printed. */
  readonly pushUrl: string
  /** The URL the base branch and a request's head are fetched from; never printed either. */
  readonly fetchUrl: string
}

/** What the settings and environment a service is built from come to. */
interface ServiceInputs {
  readonly root: string
  readonly config: FactoryConfig
  readonly environment?: HostEnvironment
  readonly limits?: HttpLimits
  /** The programs a token is asked of (`gh`, the keychain); absent, the system's. */
  readonly ports?: KeychainPorts
}

/** The forge the delivery settings or the remote's host name. */
function forgeKind(
  config: FactoryConfig,
  remoteName: string,
  remote: RemoteRepository | undefined,
): ForgeKind {
  const named = config.delivery?.forge
  if (named !== undefined) {
    return named
  }
  let known: ForgeKind | undefined
  if (remote !== undefined) {
    known = forgeOfHost(remote.host)
  }
  if (known === undefined) {
    throw new Error(
      asRefusal(
        `the remote ${remoteName} is not on github.com, gitlab.com or Azure DevOps, so factory.toml must set delivery.forge to 'github', 'gitlab' or 'azure'`,
      ),
    )
  }
  return known
}

/** The repository a forge hosts: the one its settings name, else the one the remote's URL names. */
function hostedRepository(
  kind: ForgeKind,
  named: string | undefined,
  remoteName: string,
  remote: RemoteRepository | undefined,
): string {
  const repository = named ?? remote?.path
  if (repository === undefined) {
    throw new Error(
      asRefusal(
        `the remote ${remoteName} names no hosted repository, so factory.toml must set ${REPOSITORY_SETTINGS[kind]}`,
      ),
    )
  }
  return repository
}

async function forgeOf(
  kind: ForgeKind,
  inputs: ServiceInputs,
  remoteName: string,
  url: string,
): Promise<Forge> {
  const { config, limits } = inputs
  const remote = parseRemoteUrl(url)
  if (kind === "github") {
    const settings = config.github
    if (settings === undefined) {
      throw new Error(missingTable(kind, remoteName))
    }
    const repository = hostedRepository(kind, settings.repository, remoteName, remote)
    const { apiUrl, apiVersion } = settings
    const token = await configuredToken("github", settings, apiUrl, tokenAccess(inputs))
    return githubForge({ apiUrl, apiVersion, repository, token }, limits)
  }
  if (kind === "azure") {
    return azureDeliveryForge(inputs, remoteName, remote)
  }
  const settings = config.gitlab
  if (settings === undefined) {
    throw new Error(missingTable(kind, remoteName))
  }
  const project = hostedRepository(kind, settings.project, remoteName, remote)
  const token = await configuredToken("gitlab", settings, settings.apiUrl, tokenAccess(inputs))
  return gitlabForge({ apiUrl: settings.apiUrl, project, token }, limits)
}

function missingTable(kind: ForgeKind, remoteName: string): string {
  return asRefusal(
    `the remote ${remoteName} is on ${FORGE_NAMES[kind]}, but factory.toml has no [${kind}] table to reach it with`,
  )
}

/**
 * The forge and remote URLs request delivery uses, with the token read from the environment now.
 * @throws {Error} A refusal when delivery is local, the remote does not exist, the forge or its
 * repository cannot be told, or the token's variable is unset.
 */
async function deliveryService(inputs: ServiceInputs): Promise<DeliveryService> {
  const { root, config } = inputs
  const { delivery } = config
  if (delivery === undefined) {
    throw new Error(asRefusal('factory.toml sets no [delivery] with kind = "pull_request"'))
  }
  const pushUrl = await remotePushUrl(root, delivery.remote)
  const fetchUrl = await remoteFetchUrl(root, delivery.remote)
  const kind = forgeKind(config, delivery.remote, parseRemoteUrl(pushUrl))
  return { kind, forge: await forgeOf(kind, inputs, delivery.remote, pushUrl), pushUrl, fetchUrl }
}

/**
 * The repository a GitHub or GitLab source reads when its settings name none: the remote's, but only
 * when that remote is on the service the settings reach, so one service's path is never asked of
 * another.
 */
async function sourceRepository(
  inputs: ServiceInputs,
  kind: ForgeKind,
  settings: { readonly apiUrl: string; readonly named: string | undefined },
): Promise<string> {
  if (settings.named !== undefined) {
    return settings.named
  }
  const remoteName = inputs.config.delivery?.remote ?? DEFAULT_REMOTE
  const remote = parseRemoteUrl(await remoteFetchUrl(inputs.root, remoteName))
  if (remote === undefined || !onService(kind, remote.host, settings.apiUrl)) {
    throw new Error(
      asRefusal(
        `the remote ${remoteName} does not name a repository on the ${FORGE_NAMES[kind]} that ${kind}.api_url reaches, so factory.toml must set ${REPOSITORY_SETTINGS[kind]}`,
      ),
    )
  }
  return remote.path
}

/** The subdomain a GitHub that is not github.com may serve its API from: `api.<host>`, as github.com does. */
const API_SUBDOMAIN = "api."

/**
 * Whether `host` is the service's public host or the host its configured API is served from: the
 * same host, as a server a company hosts has, or its `api.` subdomain.
 */
function onService(kind: ForgeKind, host: string, apiUrl: string): boolean {
  const apiHost = URL.parse(apiUrl)?.hostname.toLowerCase()
  return forgeOfHost(host) === kind || apiHost === host || apiHost === `${API_SUBDOMAIN}${host}`
}

async function jiraWorkSource(
  inputs: ServiceInputs,
  settings: JiraSettings,
  source: JiraSourceSettings,
): Promise<WorkSource> {
  const { environment = hostEnvironment(), limits } = inputs
  const { site, deployment } = settings
  const token = await configuredToken("jira", settings, site, tokenAccess(inputs))
  if (settings.emailEnv === undefined) {
    return jiraSource({ site, deployment, token }, source, limits)
  }
  const email = serviceToken(settings.emailEnv, "jira.email_env", environment)
  return jiraSource({ site, deployment, email, token }, source, limits)
}

/** The refusal of a source whose service has no table in the settings. */
function missingSourceTable(kind: string): Error {
  return new Error(asRefusal(`factory.toml: source.kind '${kind}' needs a [${kind}] table`))
}

/** The GitHub, GitLab or Azure DevOps source of `source`, its repository read from the settings or the remote. */
async function issueWorkSource(
  inputs: ServiceInputs,
  source: Extract<SourceSettings, { kind: ForgeKind }>,
): Promise<WorkSource> {
  const { config, limits } = inputs
  if (source.kind === "azure") {
    return await azureWorkSource(inputs, source, config.delivery?.remote ?? DEFAULT_REMOTE)
  }
  if (source.kind === "github") {
    const settings = config.github
    if (settings === undefined) {
      throw missingSourceTable(source.kind)
    }
    const { apiUrl, apiVersion, repository: named } = settings
    const repository = await sourceRepository(inputs, source.kind, { apiUrl, named })
    const token = await configuredToken("github", settings, apiUrl, tokenAccess(inputs))
    return githubSource({ apiUrl, apiVersion, repository, token }, source, limits)
  }
  const settings = config.gitlab
  if (settings === undefined) {
    throw missingSourceTable(source.kind)
  }
  const { apiUrl, project: named } = settings
  const project = await sourceRepository(inputs, source.kind, { apiUrl, named })
  const token = await configuredToken("gitlab", settings, apiUrl, tokenAccess(inputs))
  return gitlabSource({ apiUrl, project, token }, source, limits)
}

/**
 * The tracker the source settings name, with its token read from the environment now, or undefined
 * when the source is the plan records themselves.
 * @throws {Error} A refusal when the repository cannot be told or a named variable is unset.
 */
async function workSourceOf(inputs: ServiceInputs): Promise<WorkSource | undefined> {
  const { source } = inputs.config
  if (source === undefined) {
    return undefined
  }
  if (source.kind === "jira") {
    if (inputs.config.jira === undefined) {
      throw missingSourceTable(source.kind)
    }
    return await jiraWorkSource(inputs, inputs.config.jira, source)
  }
  return await issueWorkSource(inputs, source)
}

export type { DeliveryService, ServiceInputs }
export { DEFAULT_REMOTE, deliveryService, workSourceOf }
