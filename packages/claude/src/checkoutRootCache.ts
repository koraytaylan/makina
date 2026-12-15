/**
 * Caches resolved checkout roots per project directory across engine requests so repeating polls and
 * page requests avoid spawning `git rev-parse` for unchanged paths.
 */

import { checkoutRoot } from "@makina/core/dashboard.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"

const CHECKOUT_ROOT_CACHE_NAME = "claude.checkoutRootCache"
const MAX_CACHED_CHECKOUT_ROOTS = 256
/** Cache TTL for resolved roots in subdirectories. */
const CACHE_TTL_MS = 5000
/** Shorter TTL when the resolved root matches the raw input directory (e.g. before makina init). */
const IDENTITY_CACHE_TTL_MS = 1000

interface CachedCheckoutEntry {
  readonly root: Promise<string>
  expiresAt: number
}

function rootCache(): Map<string, CachedCheckoutEntry> {
  return reloadSafeRegistry(CHECKOUT_ROOT_CACHE_NAME, () => new Map<string, CachedCheckoutEntry>())
}

/** Invalidates one cached checkout root entry, or the entire cache when omitted. */
function invalidateCheckoutRootCache(directory?: string): void {
  const cache = rootCache()
  if (directory === undefined) {
    cache.clear()
    return
  }
  cache.delete(directory)
}

/** Cached {@link checkoutRoot} per `directory`; expires after TTL and evicts rejected lookups. */
function cachedCheckoutRoot(directory: string): Promise<string> {
  const cache = rootCache()
  const now = Date.now()
  const hit = cache.get(directory)
  if (hit !== undefined) {
    if (now < hit.expiresAt) {
      cache.delete(directory)
      cache.set(directory, hit)
      return hit.root
    }
    cache.delete(directory)
  }
  const entry: CachedCheckoutEntry = {
    expiresAt: Number.POSITIVE_INFINITY,
    root: checkoutRoot(directory).then(
      (resolved) => {
        let ttl = CACHE_TTL_MS
        if (resolved === directory) {
          ttl = IDENTITY_CACHE_TTL_MS
        }
        entry.expiresAt = Date.now() + ttl
        return resolved
      },
      (error: unknown) => {
        if (cache.get(directory) === entry) {
          cache.delete(directory)
        }
        throw error
      },
    ),
  }
  if (cache.size >= MAX_CACHED_CHECKOUT_ROOTS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  cache.set(directory, entry)
  return entry.root
}

export { cachedCheckoutRoot, invalidateCheckoutRootCache }
