/**
 * `makina auth login <service>` and `makina auth logout <service>`: put a service's token into the
 * system keychain, where a settings table with `token_source = "keychain"` reads it, and take it out. The
 * token is typed without echo or piped in, goes to the keychain program on its input and is never
 * printed; the item is filed under the service and the host its address is on (`--host`, which is
 * github.com, gitlab.com or dev.azure.com unless said, and for Jira the site's host).
 */
import { refusalOf } from "@makina/core/errorMessage.ts"
import type { HostEnvironment } from "@makina/core/hostEnvironment.ts"
import {
  type KeychainPorts,
  type KeychainService,
  keychainAccount,
  removeKeychainToken,
  storeKeychainToken,
} from "@makina/core/keychainToken.ts"
import { DEFAULT_KEYCHAIN_HOSTS } from "@makina/core/serviceCredential.ts"

/** What `makina auth` needs: how a secret is read, and the programs and environment the keychain is reached with. */
interface AuthContext {
  readonly secret: (prompt: string) => Promise<string>
  readonly environment: HostEnvironment
  readonly ports?: KeychainPorts
}

/** Each service as a person names it. */
const SERVICE_NAMES: Readonly<Record<KeychainService, string>> = {
  github: "GitHub",
  gitlab: "GitLab",
  azure: "Azure DevOps",
  jira: "Jira",
}

/** A host as it is written in an address: dotted names and an optional port, no scheme and no path. */
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/iu
const HOST_FLAG = "--host"
const USAGE = `makina auth login|logout github|gitlab|azure|jira [${HOST_FLAG} <host>]`

/** The service `name` is, or a refusal naming the usage. */
function serviceOf(name: string | undefined): KeychainService {
  const service = (Object.keys(SERVICE_NAMES) as KeychainService[]).find(
    (candidate) => candidate === name,
  )
  if (service === undefined) {
    throw new Error(refusalOf(`name a service: ${USAGE}`))
  }
  return service
}

/** The host the words give, or the service's own, and a refusal when it is none or is not a host. */
function hostOf(service: KeychainService, words: readonly string[]): string {
  const [flag, value, ...extra] = words
  if (flag !== undefined && (flag !== HOST_FLAG || value === undefined || extra.length > 0)) {
    throw new Error(refusalOf(`unexpected words after the service: ${USAGE}`))
  }
  const host = value ?? DEFAULT_KEYCHAIN_HOSTS[service]
  if (host === undefined) {
    throw new Error(
      refusalOf(
        `${SERVICE_NAMES[service]} has no usual host: name the site's, such as ${HOST_FLAG} example.atlassian.net`,
      ),
    )
  }
  if (!HOST_PATTERN.test(host)) {
    throw new Error(
      refusalOf(
        `${HOST_FLAG} takes a host such as github.com, not an address with a scheme or a path`,
      ),
    )
  }
  return host
}

/**
 * Runs `words` (`login github`, `logout jira --host example.atlassian.net`) and answers the lines to print.
 * @throws {Error} A refusal naming the usage, or the keychain's own.
 */
async function authCommand(words: readonly string[], context: AuthContext): Promise<string[]> {
  const [action, name, ...rest] = words
  if (action !== "login" && action !== "logout") {
    throw new Error(refusalOf(`say login or logout: ${USAGE}`))
  }
  const service = serviceOf(name)
  const host = hostOf(service, rest)
  const account = keychainAccount(service, host)
  const label = `${SERVICE_NAMES[service]} token for ${host}`
  if (action === "logout") {
    if (await removeKeychainToken(account, context.environment, context.ports)) {
      return [`Removed the ${label} from the keychain.`]
    }
    return [`No ${label} was stored.`]
  }
  const token = (await context.secret(`${label}: `)).trim()
  await storeKeychainToken(account, token, context.environment, context.ports)
  return [
    `Stored the ${label} in the keychain.`,
    `Use it with token_source = "keychain" in the [${service}] table of factory.toml, or pick the keychain in /makina-init.`,
  ]
}

export type { AuthContext }
export { authCommand }
