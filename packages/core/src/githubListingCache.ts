/** Conditional GET (ETag) caching for pages of GitHub REST listings. */
import { LINK_HEADER } from "./externalKeys.ts"
import { boundedTtlCache } from "./hostRegistry.ts"
import { NOT_MODIFIED_STATUS } from "./httpAttempt.ts"
import {
  type HttpLimits,
  MAX_SERVICE_PAGES,
  nextPageUrl,
  type ServiceReply,
  type ServiceRequest,
  servicePages,
  serviceRequest,
} from "./httpClient.ts"
import { sha256Hex } from "./sha256.ts"

/** Entries per listing page: GitHub's maximum `per_page`. */
const GITHUB_PAGE_SIZE = 100
/** Entries in a GitHub listing within the client's page cap. */
const MAX_GITHUB_LISTING_ITEMS = MAX_SERVICE_PAGES * GITHUB_PAGE_SIZE

/** Maximum cached conditional GET pages kept in memory. */
const MAX_ETAG_LISTINGS = 512

/** One cached listing page and its ETag. */
interface CachedListing {
  readonly etag: string
  readonly items: readonly unknown[]
  readonly link: string | undefined
}

const cache = boundedTtlCache<CachedListing>("githubListingPageEtags", MAX_ETAG_LISTINGS, 0)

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
  const scope = sha256Hex(JSON.stringify(first.headers))
  const { pages, truncated } = await servicePages(
    first,
    handlers.nextRequest,
    limits,
    async (request) => {
      const key = `${scope}\0${request.url}`
      const cached = cache.get(key)
      let sent = request
      if (cached) {
        sent = { ...request, headers: { ...request.headers, "If-None-Match": cached.etag } }
      }
      const reply = await serviceRequest(sent, limits)
      let reused: CachedListing | undefined
      if (reply.status === NOT_MODIFIED_STATUS) {
        reused = cached
      }
      const items = reused?.items ?? handlers.parsePage(reply.body)
      const link = reply.header(LINK_HEADER) ?? reused?.link
      const page = {
        ...reply,
        body: items,
        header: (name: string) => {
          if (name === LINK_HEADER) {
            return link
          }
          return reply.header(name)
        },
      }
      const etag = reply.header("etag") ?? reused?.etag
      // A full last page can acquire a next link without its body changing. Read it
      // unconditionally next time, since a 304 may omit pagination headers entirely.
      if (etag && (items.length < GITHUB_PAGE_SIZE || nextPageUrl(page) !== undefined)) {
        cache.set(key, { etag, items, link })
      } else {
        cache.delete(key)
      }
      return page
    },
  )
  return { items: pages.flatMap((page) => page.body as readonly unknown[]), truncated }
}

export { GITHUB_PAGE_SIZE, listWithEtag, MAX_GITHUB_LISTING_ITEMS }
