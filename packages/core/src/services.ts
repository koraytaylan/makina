/**
 * Builds the forge and the work source the factory settings name: the one place a service's token
 * is read, from the environment or for GitHub from the `gh` login, and a repository is read from a
 * Git remote.
 */
import { asRefusal } from "./errorMessage.ts"
import type { Forge } from "./forge.ts"
import { githubForge } from "./forgeGithub.ts"
import { gitlabForge } from "./forgeGitlab.ts"
import { githubHost } from "./githubCliToken.ts"
import { remoteFetchUrl, remotePushUrl } from "./gitRemote.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import type { HttpLimits } from "./httpClient.ts"
import type { KeychainPorts } from "./keychainToken.ts"
import {
  forgeOfHost,
  parseRemoteUrl,
  type RemoteRepository,
  redactUrlCredentials,
} from "./remoteRepository.ts"
import { configuredToken, tokenAccess } from "./serviceCredential.ts"
import { azureDeliveryForge, azureWorkSource } from "./servicesAzure.ts"
import { serviceToken } from "./serviceToken.ts"
import { githubSource } from "./sourceGithub.ts"
import { gitlabSource } from "./sourceGitlab.ts"
import { type JiraSourceSettings, jiraSource } from "./sourceJira.ts"
import type { FactoryConfig, ForgeKind, JiraSettings, SourceSettings } from "./types.ts"
import { type TrackerTarget, trackerTarget, type WorkSource } from "./workSource.ts"

/** Resolve the destination once. Local views never need to obtain its credentials. */
interface ResolvedTracker {
  readonly target: TrackerTarget
  readonly connect: () => Promise<WorkSource>
}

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

/**
 * The repository the remote `remoteName` names, for a GitHub or GitLab whose settings name none: only
 * when the remote is on the service `apiUrl` reaches, so one service's path is never asked of another.
 */
function remoteRepository(
  kind: ForgeKind,
  apiUrl: string,
  remoteName: string,
  remote: RemoteRepository | undefined,
): string {
  const setting = REPOSITORY_SETTINGS[kind]
  if (remote === undefined) {
    throw new Error(
      asRefusal(
        `the remote ${remoteName} names no hosted repository, so factory.toml must set ${setting}`,
      ),
    )
  }
  if (!onService(kind, remote.host, apiUrl)) {
    throw new Error(
      asRefusal(
        `the remote ${remoteName} is on ${remote.host}, not on the ${FORGE_NAMES[kind]} that ${kind}.api_url (${redactUrlCredentials(apiUrl)}) reaches, so factory.toml must set ${setting}`,
      ),
    )
  }
  return remote.path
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
    const { apiUrl, apiVersion } = settings
    const repository = settings.repository ?? remoteRepository(kind, apiUrl, remoteName, remote)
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
  const { apiUrl } = settings
  const project = settings.project ?? remoteRepository(kind, apiUrl, remoteName, remote)
  const token = await configuredToken("gitlab", settings, apiUrl, tokenAccess(inputs))
  return gitlabForge({ apiUrl, project, token }, limits)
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

/** The repository a GitHub or GitLab source reads: the one its settings name, else the remote's. */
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
  return remoteRepository(kind, settings.apiUrl, remoteName, remote)
}

/**
 * Whether `host` is the host the configured API serves: for GitHub, the GitHub host of its API
 * address (`githubHost`), and for GitLab, whose API is served under `/api/v4`, the API's own host.
 */
function onService(kind: ForgeKind, host: string, apiUrl: string): boolean {
  const api = URL.parse(apiUrl)
  if (api === null) {
    return false
  }
  const apiHost = api.hostname.toLowerCase()
  if (kind === "github") {
    return githubHost(api, apiHost) === host
  }
  return apiHost === host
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
async function resolveIssueTracker(
  inputs: ServiceInputs,
  source: Extract<SourceSettings, { kind: ForgeKind }>,
): Promise<ResolvedTracker> {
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
    return {
      target: trackerTarget("github", apiUrl, repository),
      connect: async () => {
        const token = await configuredToken("github", settings, apiUrl, tokenAccess(inputs))
        return githubSource({ apiUrl, apiVersion, repository, token }, source, limits)
      },
    }
  }
  const settings = config.gitlab
  if (settings === undefined) {
    throw missingSourceTable(source.kind)
  }
  const { apiUrl, project: named } = settings
  const project = await sourceRepository(inputs, source.kind, { apiUrl, named })
  return {
    target: trackerTarget("gitlab", apiUrl, project),
    connect: async () => {
      const token = await configuredToken("gitlab", settings, apiUrl, tokenAccess(inputs))
      return gitlabSource({ apiUrl, project, token }, source, limits)
    },
  }
}

/** The resolved tracker and its adapter factory, without a tracker call or token lookup. */
async function resolveTracker(
  inputs: ServiceInputs,
  source: SourceSettings,
): Promise<ResolvedTracker> {
  if (source.kind === "jira") {
    const { jira } = inputs.config
    if (jira === undefined) {
      throw missingSourceTable(source.kind)
    }
    return {
      target: trackerTarget("jira", jira.site, jira.deployment),
      connect: () => jiraWorkSource(inputs, jira, source),
    }
  }
  return await resolveIssueTracker(inputs, source)
}

/** Connect to the configured tracker, reading its credentials now. */
async function workSourceOf(inputs: ServiceInputs): Promise<WorkSource | undefined> {
  const { source } = inputs.config
  if (source === undefined) {
    return undefined
  }
  return (await resolveTracker(inputs, source)).connect()
}

export type { DeliveryService, ResolvedTracker, ServiceInputs }
export { DEFAULT_REMOTE, deliveryService, resolveTracker, workSourceOf }
