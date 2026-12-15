/**
 * Builds the forge and the work source the factory settings name: the one place a service's token
 * is read, from the environment or for GitHub from the `gh` login, and a repository is read from a
 * Git remote.
 */
import { createHash } from "node:crypto"
import type { DeliveryRecord } from "./deliveryRecord.ts"
import { asRefusal, errorMessage } from "./errorMessage.ts"
import type { Forge } from "./forge.ts"
import { githubForge } from "./forgeGithub.ts"
import { gitlabForge } from "./forgeGitlab.ts"
import { remoteFetchUrl, remotePushUrl } from "./gitRemote.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import type { HttpLimits } from "./httpClient.ts"
import type { KeychainPorts } from "./keychainToken.ts"
import { parseRemoteUrl, type RemoteRepository } from "./remoteRepository.ts"
import { configuredToken, tokenAccess } from "./serviceCredential.ts"
import { azureDeliveryForge, azureWorkSource } from "./servicesAzure.ts"
import { forgeKind, missingTable, remoteRepository } from "./servicesRemote.ts"
import { serviceToken } from "./serviceToken.ts"
import { frameRecord } from "./snapshotEntries.ts"
import { githubSource } from "./sourceGithub.ts"
import { gitlabSource } from "./sourceGitlab.ts"
import { type JiraSourceSettings, jiraSource } from "./sourceJira.ts"
import type { FactoryConfig, ForgeKind, JiraSettings, SourceSettings } from "./types.ts"
import { type TrackerDestination, trackerDestination, type WorkSource } from "./workSource.ts"

/** Resolve the destination once. Local views never need to obtain its credentials. */
interface ResolvedTracker {
  readonly target: TrackerDestination
  readonly connect: () => Promise<WorkSource>
}

/** The remote a GitHub, GitLab or Azure DevOps source reads its repository from when delivery names none. */
const DEFAULT_REMOTE = "origin"

/** Location and adapter resolved together so the destination check precedes even credential lookup. */
interface ResolvedForge {
  readonly apiUrl: string
  readonly path: readonly string[]
  readonly connect: () => Promise<Forge>
}

/** The forge repository and Git transport addresses of one delivery. */
interface DeliveryTarget {
  readonly kind: ForgeKind
  readonly destination: string
  /** The URL the plan's head is pushed to; it may embed a credential, so it is never printed. */
  readonly pushUrl: string
  /** The URL the base branch and a request's head are fetched from; never printed either. */
  readonly fetchUrl: string
}

interface DeliveryService extends DeliveryTarget {
  readonly forge: Forge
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

function forgeOf(
  kind: ForgeKind,
  inputs: ServiceInputs,
  remoteName: string,
  remote: RemoteRepository | undefined,
): ResolvedForge {
  const { config, limits } = inputs
  if (kind === "github") {
    const settings = config.github
    if (settings === undefined) {
      throw new Error(missingTable(kind, remoteName))
    }
    const { apiUrl, apiVersion } = settings
    const repository = settings.repository ?? remoteRepository(kind, apiUrl, remoteName, remote)
    return {
      apiUrl,
      path: [repository],
      connect: async () => {
        const token = await configuredToken("github", settings, apiUrl, tokenAccess(inputs))
        return githubForge({ apiUrl, apiVersion, repository, token }, limits)
      },
    }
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
  return {
    apiUrl,
    path: [project],
    connect: async () => {
      const token = await configuredToken("gitlab", settings, apiUrl, tokenAccess(inputs))
      return gitlabForge({ apiUrl, project, token }, limits)
    },
  }
}

/** HTTP userinfo can rotate. Keep SSH users, ports, local paths and query strings distinct. */
const HTTP_CREDENTIALS = /^(?<scheme>https?:\/\/)[^/?#]*@/iu

/** Resolve once and verify the recorded destination before any forge call, fetch, push or resume. */
async function resolveDelivery(
  inputs: ServiceInputs,
  recorded?: DeliveryRecord,
): Promise<DeliveryTarget & Pick<ResolvedForge, "connect">> {
  const { root, config } = inputs
  const { delivery } = config
  if (delivery === undefined) {
    throw new Error(asRefusal('factory.toml sets no [delivery] with kind = "pull_request"'))
  }
  const pushUrl = await remotePushUrl(root, delivery.remote)
  const fetchUrl = await remoteFetchUrl(root, delivery.remote)
  const remote = parseRemoteUrl(pushUrl)
  const kind = forgeKind(config, delivery.remote, remote)
  const { apiUrl, path, connect } = forgeOf(kind, inputs, delivery.remote, remote)
  const hash = createHash("sha256")
  for (const field of [kind, new URL(apiUrl).href, ...path]) {
    frameRecord(hash, field)
  }
  for (const url of [pushUrl, fetchUrl]) {
    frameRecord(hash, url.replace(HTTP_CREDENTIALS, "$<scheme>"))
  }
  const destination = hash.digest("hex")
  const target = { kind, destination, pushUrl, fetchUrl, connect }
  if (recorded !== undefined) {
    assertDeliveryTarget(target, recorded)
  }
  return target
}

function assertDeliveryTarget(
  { kind, destination }: DeliveryTarget,
  recorded: DeliveryRecord,
): void {
  if (recorded.destination === undefined && recorded.forge === kind) {
    throw new Error(
      asRefusal(
        `the delivery record for ${recorded.branch} has no destination. Verify the original request, forge repository and Git remote before adding delivery.destination to the checkpoint as described in README.md. The current destination digest is ${destination}`,
      ),
    )
  }
  if (recorded.forge !== kind || recorded.destination !== destination) {
    throw new Error(
      asRefusal(
        `the delivery destination changed for ${recorded.branch}. Restore the original forge, API address, repository and Git push and fetch URLs before trying again`,
      ),
    )
  }
}

/** Connect only to a destination verified against the run's existing request, when it has one. */
async function deliveryService(
  inputs: ServiceInputs,
  recorded?: DeliveryRecord,
  existing?: DeliveryService,
): Promise<DeliveryService> {
  if (existing !== undefined && recorded !== undefined) {
    assertDeliveryTarget(existing, recorded)
    return existing
  }
  const { connect, ...target } = await resolveDelivery(inputs, recorded)
  return { ...target, forge: await connect() }
}

/** Refuse a changed or unverifiable destination even for a resume that skips the forge lookup. */
async function deliveryResumeRefusal(
  inputs: ServiceInputs,
  recorded: DeliveryRecord,
): Promise<string | undefined> {
  try {
    await resolveDelivery(inputs, recorded)
    return undefined
  } catch (error) {
    return asRefusal(errorMessage(error))
  }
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
      target: trackerDestination("github", apiUrl, repository),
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
    target: trackerDestination("gitlab", apiUrl, project),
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
      target: trackerDestination("jira", jira.site, jira.deployment),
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

export type { DeliveryService, ResolvedForge, ResolvedTracker, ServiceInputs }
export { DEFAULT_REMOTE, deliveryResumeRefusal, deliveryService, resolveTracker, workSourceOf }
