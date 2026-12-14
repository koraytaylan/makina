/**
 * Caches resolved checkout roots per project directory across engine requests so repeating polls and
 * page requests avoid spawning `git rev-parse` for unchanged paths.
 */

import { checkoutRoot } from "@makina/core/dashboard.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"

const CHECKOUT_ROOT_CACHE_NAME = "claude.checkoutRootCache"
const MAX_CACHED_CHECKOUT_ROOTS = 256

function rootCache(): Map<string, Promise<string>> {
  return reloadSafeRegistry(CHECKOUT_ROOT_CACHE_NAME, () => new Map<string, Promise<string>>())
}

/** Cached {@link checkoutRoot} per `directory`; rejected lookups are evicted so callers can recover. */
function cachedCheckoutRoot(directory: string): Promise<string> {
  const cache = rootCache()
  const hit = cache.get(directory)
  if (hit !== undefined) {
    cache.delete(directory)
    cache.set(directory, hit)
    return hit
  }
  const pending = checkoutRoot(directory).catch((error: unknown) => {
    if (cache.get(directory) === pending) {
      cache.delete(directory)
    }
    throw error
  })
  if (cache.size >= MAX_CACHED_CHECKOUT_ROOTS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  cache.set(directory, pending)
  return pending
}

export { cachedCheckoutRoot }
