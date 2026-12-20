/**
 * The one bounded HTTP client every service adapter (GitHub, GitLab, Azure DevOps, Jira) uses: a deadline per attempt,
 * a byte cap per reply, bounded retries, a page cap per listing, no redirect and no clear-text credential.
 */
import { doublingBackoffMs } from "./backoff.ts"
import { asRefusal } from "./errorMessage.ts"
import { AUTHORIZATION_HEADER, LINK_HEADER, PRIVATE_TOKEN_HEADER } from "./externalKeys.ts"
import { boundedTtlCache } from "./hostRegistry.ts"
import { type AttemptFailure, attemptOnce, namedRequest, requestLabel } from "./httpAttempt.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { abortableDelay } from "./pluginLifetime.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { urlInsecurity } from "./serviceUrl.ts"
import { sha256Hex } from "./sha256.ts"

type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE"

/** One request to a service. */
interface ServiceRequest {
  /** The service's name as a person reads it in a failure: "GitHub", "GitLab", "Azure DevOps" or "Jira". */
  readonly service: string
  readonly method: HttpMethod
  /** Absolute URL: https, or http only to a loopback host. */
  readonly url: string
  /** Request headers, the credential among them. Never echoed anywhere. */
  readonly headers: Readonly<Record<string, string>>
  /** Sent as JSON when present. */
  readonly body?: unknown
  /** The media type the body is sent as, when the service wants a JSON dialect such as JSON Patch. */
  readonly contentType?: string
  /** Override whether failed/timed-out attempts may be retried, e.g. for read-only POST queries. */
  readonly idempotent?: boolean
  readonly signal?: AbortSignal
}

/** A reply with a 2xx status. */
interface ServiceReply {
  readonly status: number
  /** The parsed JSON body; undefined when the body is empty. */
  readonly body: unknown
  /** One response header by its lower-case name. */
  readonly header: (name: string) => string | undefined
}

/** The bounds of one request; production passes none and gets the defaults. */
interface HttpLimits {
  /** Deadline of one attempt, its body read included. */
  readonly timeoutMs: number
  /** Cap on one reply's body. */
  readonly maxBytes: number
  /** Attempts in all, the first included. */
  readonly attempts: number
  /** First retry delay, doubled per retry. */
  readonly backoffMs: number
}

/** Deadline of one attempt. */
const DEFAULT_TIMEOUT_MS = 30_000
/** Cap on one reply's body: 2 MiB. */
const DEFAULT_MAX_BYTES = 2_097_152
/** Attempts in all for one request. */
const DEFAULT_ATTEMPTS = 4
/** First retry delay. */
const DEFAULT_BACKOFF_MS = 1000

const DEFAULT_HTTP_LIMITS: HttpLimits = {
  timeoutMs: DEFAULT_TIMEOUT_MS,
  maxBytes: DEFAULT_MAX_BYTES,
  attempts: DEFAULT_ATTEMPTS,
  backoffMs: DEFAULT_BACKOFF_MS,
}

/** Cap on a wait the service asks for; a longer one fails the request at once. */
const MAX_SERVICE_WAIT_MS = 60_000

/** A service can refuse the next poll as well as a retry. Share only the deadline and
 * status across callers at one origin using the same credential, never a response or token. */
const MAX_SERVICE_COOLDOWNS = 256
const COOLDOWNS = boundedTtlCache<{ retryAt: number; status: number }>(
  "serviceCooldowns",
  MAX_SERVICE_COOLDOWNS,
  0,
)

function rememberWait(key: string, error: HttpRequestError): void {
  const { retryAt, status } = error
  if (
    retryAt !== undefined &&
    status !== undefined &&
    retryAt > Math.max(Date.now(), COOLDOWNS.get(key)?.retryAt ?? 0)
  ) {
    COOLDOWNS.set(key, { retryAt, status })
  }
}

/** Cap on the pages one listing reads. */
const MAX_SERVICE_PAGES = 10

/** `url` when it is https, or http to a loopback host; otherwise a refusal naming `setting`. */
function secureServiceUrl(url: string, setting: string): string {
  const insecurity = urlInsecurity(url)
  if (insecurity !== undefined) {
    throw new Error(asRefusal(`the URL ${setting} names ${insecurity}`))
  }
  return url
}

/**
 * Send `request` within `limits` and return its 2xx reply. Every failure is an HttpRequestError, except
 * the caller's own abort, which rejects at once with its signal's reason and is never retried.
 */
function serviceRequest(
  request: ServiceRequest,
  limits: HttpLimits = DEFAULT_HTTP_LIMITS,
): Promise<ServiceReply> {
  const insecurity = urlInsecurity(request.url)
  if (insecurity !== undefined) {
    const message = asRefusal(
      `the ${request.service} request ${request.method} was not sent: its URL ${insecurity}`,
    )
    return Promise.reject(new HttpRequestError(request.service, "insecure", message))
  }
  const url = new URL(request.url)
  const label = requestLabel(request, url)
  const credentials = Object.entries(request.headers)
    .filter(([name]) => [AUTHORIZATION_HEADER, PRIVATE_TOKEN_HEADER].includes(name.toLowerCase()))
    .map(([, value]) => value)
  const key = sha256Hex(JSON.stringify([url.origin, ...credentials]))
  const waitSignal = request.signal ?? new AbortController().signal
  let lastFailure: HttpRequestError | undefined
  return repeatSequentially(async (attempt): Promise<ServiceReply | typeof REPEAT> => {
    waitSignal.throwIfAborted()
    const held = COOLDOWNS.get(key)
    if (held && held.retryAt > Date.now()) {
      const next = `${label.service} allows the next request at ${new Date(held.retryAt).toISOString()}`
      if (lastFailure !== undefined) {
        // A sibling can impose a longer wait between attempts. Keep the evidence of our own attempt.
        throw new HttpRequestError(
          label.service,
          lastFailure.kind,
          `${lastFailure.message}. The retry was not sent; ${next}`,
          {
            status: lastFailure.status,
            retryAt: held.retryAt,
          },
        )
      }
      const message = `${label.service} request ${namedRequest(label)} was not sent; ${next}`
      throw new HttpRequestError(label.service, "cooldown", message, held)
    }
    const outcome = await attemptOnce(request, label, limits)
    if (!("error" in outcome)) {
      return outcome
    }
    lastFailure = outcome.error
    rememberWait(key, outcome.error)
    await abortableDelay(retryWaitMs(outcome, attempt + 1, limits), waitSignal)
    waitSignal.throwIfAborted()
    return REPEAT
  })
}

/**
 * The wait before retry `retry` (1-based): the service's own wait when it named one, else the doubling
 * backoff. Throws the attempt's error when it is not retried, the attempts are spent, or the service's
 * wait passes MAX_SERVICE_WAIT_MS (the error then says when the service allows the next request).
 */
function retryWaitMs(failure: AttemptFailure, retry: number, limits: HttpLimits): number {
  if (!failure.retryable || retry >= limits.attempts) {
    throw failure.error
  }
  if (failure.waitMs === undefined) {
    return doublingBackoffMs(limits.backoffMs, retry)
  }
  if (failure.waitMs > MAX_SERVICE_WAIT_MS) {
    throw failure.error
  }
  return failure.waitMs
}

/** One `<target>; params` entry of a `Link` header, up to the next entry's `<`. */
const LINK_ENTRY = /<(?<target>[^>]*)>(?<parameters>[^<]*)/gu
/** The `rel` parameter of a link entry, quoted or not. */
const REL_PARAMETER = /(?:^|;)\s*rel\s*=\s*(?:"(?<quoted>[^"]*)"|(?<bare>[^\s;,"]+))/iu
/** The whitespace between the relation types of one `rel` value. */
const RELATION_SEPARATOR = /\s+/u

/** The URL of the next page a reply's `Link` header names (`rel="next"`, RFC 8288), or undefined. */
function nextPageUrl(reply: ServiceReply): string | undefined {
  const header = reply.header(LINK_HEADER)
  if (header === undefined) {
    return undefined
  }
  for (const entry of header.matchAll(LINK_ENTRY)) {
    const rel = REL_PARAMETER.exec(entry.groups?.parameters ?? "")?.groups
    const relations = (rel?.quoted ?? rel?.bare ?? "").toLowerCase().split(RELATION_SEPARATOR)
    if (relations.includes("next")) {
      return entry.groups?.target
    }
  }
  return undefined
}

/** The following request, refused when it repeats a page or leaves the first request's origin. */
function checkedFollowing(
  first: ServiceRequest,
  following: ServiceRequest,
  seen: ReadonlySet<string>,
): ServiceRequest {
  const label = requestLabel(first, new URL(first.url))
  if (seen.has(following.url)) {
    const message = `${first.service} named a page of ${namedRequest(label)} it already sent as the next one`
    throw new HttpRequestError(first.service, "malformed", message)
  }
  const target = URL.parse(following.url)
  const { origin } = new URL(first.url)
  if (target !== null && target.origin !== origin) {
    const message = asRefusal(
      `${first.service} named a next page of ${namedRequest(label)} at another address (${target.origin}) than the one it was asked at (${origin}); the credential is never sent there. When that address is the service's own, name it in the service's settings`,
    )
    throw new HttpRequestError(first.service, "insecure", message)
  }
  return following
}

/**
 * Follow a listing page by page: `first` is requested, `next` names the following request or undefined,
 * and the pages are returned in order. It stops at MAX_SERVICE_PAGES and says so with `truncated`. A next
 * page already read, or one at another origin than `first` (where its credential would go), fails.
 */
function servicePages(
  first: ServiceRequest,
  next: (reply: ServiceReply, request: ServiceRequest) => ServiceRequest | undefined,
  limits: HttpLimits = DEFAULT_HTTP_LIMITS,
  readPage: typeof serviceRequest = serviceRequest,
): Promise<{ readonly pages: readonly ServiceReply[]; readonly truncated: boolean }> {
  const pages: ServiceReply[] = []
  const seen = new Set<string>()
  let request = first
  return repeatSequentially(async () => {
    seen.add(request.url)
    const reply = await readPage(request, limits)
    pages.push(reply)
    const following = next(reply, request)
    if (following === undefined) {
      return { pages, truncated: false }
    }
    request = checkedFollowing(first, following, seen)
    if (pages.length >= MAX_SERVICE_PAGES) {
      return { pages, truncated: true }
    }
    return REPEAT
  })
}

export type { HttpLimits, HttpMethod, ServiceReply, ServiceRequest }
export {
  DEFAULT_HTTP_LIMITS,
  MAX_SERVICE_PAGES,
  MAX_SERVICE_WAIT_MS,
  nextPageUrl,
  secureServiceUrl,
  servicePages,
  serviceRequest,
}
