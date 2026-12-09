/**
 * The token of a service table, wherever its `token_source` says it is kept: the environment variable
 * its `token_env` names, the login of the `gh` command line (GitHub only), or the system keychain.
 * The one place a token is looked up for a request; a token is read each time a service is built.
 */

import { PUBLIC_HOST } from "./githubApi.ts"
import { githubCliToken, githubHost } from "./githubCliToken.ts"
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import {
  type KeychainPorts,
  type KeychainService,
  keychainAccount,
  keychainToken,
} from "./keychainToken.ts"
import { serviceToken } from "./serviceToken.ts"
import type { ServiceToken } from "./types.ts"

/** The host a service is served from when no address says otherwise, which `makina auth login` stores for. */
const DEFAULT_KEYCHAIN_HOSTS: Readonly<Partial<Record<KeychainService, string>>> = {
  github: PUBLIC_HOST,
  gitlab: "gitlab.com",
  azure: "dev.azure.com",
}

/**
 * The host the keychain item of a service table is filed under: the host of its address, and for
 * GitHub the GitHub host its API address serves (`githubHost`), the one a login names.
 */
function keychainHost(service: KeychainService, address: string): string {
  const parsed = URL.parse(address)
  if (parsed === null) {
    return address.toLowerCase()
  }
  const host = parsed.host.toLowerCase()
  if (service === "github") {
    return githubHost(parsed, host)
  }
  return host
}

/** What a token is looked up with: the host's environment, and the programs it is asked of (a test states its own). */
interface TokenAccess {
  readonly environment: HostEnvironment
  readonly ports?: KeychainPorts | undefined
}

/** The access `inputs` give: their environment, else the host's, and the programs they state. */
function tokenAccess(inputs: {
  readonly environment?: HostEnvironment | undefined
  readonly ports?: KeychainPorts | undefined
}): TokenAccess {
  return { environment: inputs.environment ?? hostEnvironment(), ports: inputs.ports }
}

/**
 * The token a service table gives.
 * @param service The table's service, which names its setting in a refusal and its keychain item.
 * @param address The address the service is served from: the table's `api_url`, or a Jira `site`.
 * @throws {Error} A refusal, quoting no token, when the variable is unset or the `gh` login or the
 *   keychain gives none.
 */
async function configuredToken(
  service: KeychainService,
  settings: ServiceToken<"gh" | "keychain">,
  address: string,
  { environment, ports }: TokenAccess,
): Promise<string> {
  if (settings.tokenEnv !== undefined) {
    return serviceToken(settings.tokenEnv, `${service}.token_env`, environment)
  }
  if (settings.tokenSource === "gh") {
    return await githubCliToken(address, environment, ports)
  }
  return await keychainToken(
    keychainAccount(service, keychainHost(service, address)),
    environment,
    ports,
  )
}

export type { TokenAccess }
export { configuredToken, DEFAULT_KEYCHAIN_HOSTS, keychainHost, tokenAccess }
