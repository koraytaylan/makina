/** Conditional GET (ETag) caching for single-page GitHub REST listings. */
import { boundedTtlCache } from "./hostRegistry.ts"
import { NOT_MODIFIED_STATUS } from "./httpAttempt.ts"
import {
  type HttpLimits,
  MAX_SERVICE_PAGES,
  type ServiceReply,
  type ServiceRequest,
  serviceRemainingPages,
  serviceRequest,
} from "./httpClient.ts"

/** Entries per listing page: GitHub's maximum `per_page`. */
const GITHUB_PAGE_SIZE = 100
/** Entries in a GitHub listing within the client's page cap. */
const MAX_GITHUB_LISTING_ITEMS = MAX_SERVICE_PAGES * GITHUB_PAGE_SIZE

/** Maximum cached conditional GET listings kept in memory. */
const MAX_ETAG_LISTINGS = 512

/** One cached listing page and its ETag. */
interface CachedListing {
  readonly etag: string
  readonly items: readonly unknown[]
  readonly truncated: boolean
}

function listingEtagCache() {
  return boundedTtlCache<CachedListing>("githubListingEtags", MAX_ETAG_LISTINGS, 0)
}

/**
 * Fetch a GitHub listing with conditional `If-None-Match` validation when cached, reusing the
 * cached items on `304 Not Modified` without spending primary rate-limit budget.
 */
async function listWithEtag(
  first: ServiceRequest,
  limits: HttpLimits,
  handlers: {
    readonly parsePage: (body: unknown) => readonly unknown[]
    readonly nextRequest: (
      reply: ServiceReply,
      request: ServiceRequest,
    ) => ServiceRequest | undefined
  },
): Promise<{ readonly items: readonly unknown[]; readonly truncated: boolean }> {
  const cache = listingEtagCache()
  const cached = cache.get(first.url)
  let sent = first
  if (cached !== undefined) {
    sent = { ...first, headers: { ...first.headers, "If-None-Match": cached.etag } }
  }
  const firstReply = await serviceRequest(sent, limits)
  if (firstReply.status === NOT_MODIFIED_STATUS && cached !== undefined) {
    return { items: cached.items, truncated: cached.truncated }
  }
  const following = handlers.nextRequest(firstReply, first)
  if (following === undefined) {
    const pageItems = handlers.parsePage(firstReply.body)
    const etag = firstReply.header("etag")
    if (etag !== undefined) {
      cache.set(first.url, { etag, items: pageItems, truncated: false })
    }
    return { items: pageItems, truncated: false }
  }
  const { pages, truncated } = await serviceRemainingPages(
    first,
    firstReply,
    handlers.nextRequest,
    limits,
  )
  return {
    items: pages.flatMap((page) => handlers.parsePage(page.body)),
    truncated,
  }
}

export { GITHUB_PAGE_SIZE, listWithEtag, MAX_GITHUB_LISTING_ITEMS }
