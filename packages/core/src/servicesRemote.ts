/** Forge and repository inference shared by delivery and work sources. */
import { asRefusal } from "./errorMessage.ts"
import { githubHost } from "./githubCliToken.ts"
import { forgeOfHost, type RemoteRepository, redactUrlCredentials } from "./remoteRepository.ts"
import type { FactoryConfig, ForgeKind } from "./types.ts"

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

function missingTable(kind: ForgeKind, remoteName: string): string {
  return asRefusal(
    `the remote ${remoteName} is on ${FORGE_NAMES[kind]}, but factory.toml has no [${kind}] table to reach it with`,
  )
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

export { forgeKind, missingTable, remoteRepository }
