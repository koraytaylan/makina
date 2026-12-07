/**
 * The environment variables the factory settings name for a service's token or account, kept out of every process
 * the host starts for work it does not control: a role's process, a role's shell and every gate, fix, witness and
 * setup command. Those run code and text that came from a tracker, so a variable they can read is one they can send
 * anywhere. The host itself still reads the variables from its own environment when it sends a request.
 *
 * The names are process-wide and only ever accumulate: settings read for a second repository add theirs, and a name
 * a later read no longer gives stays removed, since removing a variable a role or gate does not need is harmless.
 */
import { reloadSafeRegistry } from "./hostRegistry.ts"
import type { FactoryConfig } from "./types.ts"

/** The registry key of the process-wide set of variable names {@link withoutServiceSecrets} removes. */
const SERVICE_SECRETS_REGISTRY = "serviceSecretNames"

function serviceSecretNames(): Set<string> {
  return reloadSafeRegistry(SERVICE_SECRETS_REGISTRY, () => new Set<string>())
}

/** Adds every variable `config` names for a service's token or account to the names removed from now on. */
function registerServiceSecrets(
  config: Pick<FactoryConfig, "github" | "gitlab" | "azure" | "jira">,
): void {
  const named = [
    config.github?.tokenEnv,
    config.gitlab?.tokenEnv,
    config.azure?.tokenEnv,
    config.jira?.tokenEnv,
    config.jira?.emailEnv,
  ]
  const names = serviceSecretNames()
  for (const name of named) {
    if (name !== undefined) {
      names.add(name)
    }
  }
}

/** The names the settings read so far give for a service's token or account. */
function registeredServiceSecrets(): readonly string[] {
  return [...serviceSecretNames()]
}

/** A copy of `environment`, in its own order, without any variable the settings read so far name for a service. */
function withoutServiceSecrets(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const names = serviceSecretNames()
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !names.has(name)))
}

export {
  registeredServiceSecrets,
  registerServiceSecrets,
  SERVICE_SECRETS_REGISTRY,
  withoutServiceSecrets,
}
