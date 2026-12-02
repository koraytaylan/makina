/** Namespace prefix of every process-wide registry key this plugin owns. */
const REGISTRY_NAMESPACE = "opencode-makina"

/** The global symbol a registry entry lives under; tests address state through it, never by re-spelling the key. */
export function registryKey(name: string): symbol {
  return Symbol.for(`${REGISTRY_NAMESPACE}.${name}`)
}

/**
 * One process-wide value shared by every plugin instance, reloaded modules
 * included: it lives on `globalThis` under the registered symbol
 * `opencode-makina.<name>`, so a hot reload or a second location-scoped
 * instance reaches the same live state instead of a fresh, divergent copy.
 *
 * @param name The registry's stable key suffix; renaming it orphans live state.
 * @param create Builds the value the first time any instance asks for it.
 * @returns The existing value, or the newly created and stored one.
 */
export function reloadSafeRegistry<T>(name: string, create: () => T): T {
  const key = registryKey(name)
  const host = globalThis as typeof globalThis & Record<symbol, T | undefined>
  const existing = host[key]
  if (existing !== undefined) {
    return existing
  }
  const value = create()
  host[key] = value
  return value
}
