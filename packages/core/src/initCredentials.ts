/**
 * What `/makina-init` does when a service's `token_source` is `keychain` and the keychain holds no
 * token yet: it asks for the token in a prompt of the operating system that hides what is typed
 * (`securePrompt.ts`), stores it, and lets the check go on, so the setup needs no second step. The
 * token is held in memory only between the prompt and the store; where no such prompt can be shown, or
 * the person cancels it, nothing is stored and the check reports the missing token as it always did.
 */
import { type HostEnvironment, hostEnvironment } from "./hostEnvironment.ts"
import { SERVICE_NAMES } from "./initWizardServices.ts"
import type { MissingKeychainTokenError } from "./keychainMissingError.ts"
import { type KeychainPorts, storeKeychainToken } from "./keychainToken.ts"
import { askSecret, type SecretPromptPorts } from "./securePrompt.ts"

/** How a token a check found missing is provided. */
interface CredentialSetup {
  /**
   * Asks for and stores the token `missing` names.
   * @returns The line that says it was stored, or undefined when nothing was (declined, or no prompt).
   * @throws {Error} A refusal when the keychain refuses the token.
   */
  readonly provide: (missing: MissingKeychainTokenError) => Promise<string | undefined>
}

/** The programs a setup asks and stores through; a test states its own. */
interface CredentialPorts {
  readonly keychain?: KeychainPorts | undefined
  readonly prompt?: SecretPromptPorts | undefined
}

/** The title of the prompt. */
const PROMPT_TITLE = "makina: store a token"

/** A host as a prompt may show it: what an address holds, never markup or quotes. */
const UNSAFE_HOST_CHARACTERS = /[^a-z0-9.:_-]/gu

/** The service and the host an account names, `jira:example.atlassian.net`; the host may hold a port. */
function accountParts(account: string): { service: string; host: string } {
  const split = account.indexOf(":")
  return {
    service: account.slice(0, split),
    host: account.slice(split + 1).replaceAll(UNSAFE_HOST_CHARACTERS, ""),
  }
}

/** The name a person knows a service by, or the account's own word. */
function serviceName(service: string): string {
  const names: Readonly<Record<string, string>> = SERVICE_NAMES
  return names[service] ?? service
}

/** The setup that asks in the system's own prompt and stores in the system keychain. */
function keychainSetup(
  environment: HostEnvironment = hostEnvironment(),
  ports: CredentialPorts = {},
): CredentialSetup {
  return {
    provide: async (missing) => {
      const { service, host } = accountParts(missing.account)
      const name = serviceName(service)
      const answer = await askSecret(
        {
          title: PROMPT_TITLE,
          message: `Enter your ${name} personal access token for ${host}. It is stored in your system keychain and never shown or logged.`,
        },
        environment,
        ports.prompt,
      )
      if (answer.kind !== "secret") {
        return
      }
      await storeKeychainToken(missing.account, answer.secret.trim(), environment, ports.keychain)
      return `Stored the ${name} token for ${host} in the system keychain.`
    },
  }
}

export type { CredentialPorts, CredentialSetup }
export { keychainSetup }
