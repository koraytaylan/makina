/** Namespace prefix of every process-wide registry key this plugin owns. */
const REGISTRY_NAMESPACE = "opencode-makina"

/** The global symbol a registry entry lives under; tests address state through it, never by re-spelling the key. */
function registryKey(name: string): symbol {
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
function reloadSafeRegistry<T>(name: string, create: () => T): T {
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

/** One cached entry paired with when it was stored. */
interface TtlCacheEntry<Value> {
  readonly value: Value
  readonly cachedAt: number
}

/** Reload-safe bounded LRU+TTL cache stored on {@link reloadSafeRegistry}. */
interface BoundedTtlCache<Value> {
  readonly get: (key: string, now?: number) => Value | undefined
  readonly set: (key: string, value: Value, now?: number) => void
  readonly delete: (key: string) => void
  readonly clear: () => void
}

/**
 * A reload-safe, LRU-bounded map whose entries expire after `ttlMs` (pass `0` or less to keep entries
 * without time expiry). Re-reading an existing key refreshes its LRU order without extending TTL.
 */
function boundedTtlCache<Value>(
  name: string,
  maxEntries: number,
  ttlMs: number,
): BoundedTtlCache<Value> {
  const entries = (): Map<string, TtlCacheEntry<Value>> =>
    reloadSafeRegistry(name, () => new Map<string, TtlCacheEntry<Value>>())
  return {
    get(key, now = Date.now()) {
      const cache = entries()
      const hit = cache.get(key)
      if (hit === undefined) {
        return
      }
      if (ttlMs > 0 && now - hit.cachedAt >= ttlMs) {
        cache.delete(key)
        return
      }
      cache.delete(key)
      cache.set(key, hit)
      return hit.value
    },
    set(key, value, now = Date.now()) {
      const cache = entries()
      if (cache.has(key)) {
        cache.delete(key)
      } else if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) {
          cache.delete(oldest)
        }
      }
      cache.set(key, { value, cachedAt: now })
    },
    delete(key) {
      entries().delete(key)
    },
    clear() {
      entries().clear()
    },
  }
}

interface BoundedCacheScan<Value> {
  readonly get: (key: string) => Value | undefined
  readonly keep: (key: string, value: Value) => void
  readonly publish: () => void
}

/** Keep the previous cache readable while a scan fills its own. Charge retained entries to the same limits. */
function boundedCacheScan<Value>(
  name: string,
  maxEntries: number,
  budget?: { maxBytes: number; bytes: (value: Value) => number },
): BoundedCacheScan<Value> {
  const registry = reloadSafeRegistry(name, () => ({ entries: new Map<string, Value>() }))
  const previous = registry.entries
  const current = new Map<string, Value>()
  let bytes = 0
  function keep(key: string, value: Value) {
    if (current.size >= maxEntries && !current.has(key)) {
      return
    }
    if (budget !== undefined) {
      let next = bytes + budget.bytes(value)
      if (current.has(key)) {
        next -= budget.bytes(current.get(key) as Value)
      }
      if (next > budget.maxBytes) {
        return
      }
      bytes = next
    }
    current.set(key, value)
  }
  return {
    get: (key) => previous.get(key),
    keep,
    publish() {
      if (registry.entries !== previous || current.size === 0) {
        return
      }
      for (const [key, value] of previous) {
        if (current.size >= maxEntries) {
          break
        }
        if (!current.has(key)) {
          keep(key, value)
        }
      }
      registry.entries = current
    },
  }
}

export type { BoundedCacheScan, BoundedTtlCache }
export { boundedCacheScan, boundedTtlCache, registryKey, reloadSafeRegistry }
