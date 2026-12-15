/** What the GitHub forge and work source share: the connection, its requests, listing by pages and reply guards. */
import { asRefusal } from "./errorMessage.ts"
import {
  ACCEPT_HEADER,
  AUTHORIZATION_HEADER,
  PER_PAGE_KEY,
  USER_AGENT_HEADER,
  X_GITHUB_API_VERSION_HEADER,
} from "./externalKeys.ts"
import { listWithEtag } from "./githubListingCache.ts"
import {
  DEFAULT_HTTP_LIMITS,
  type HttpLimits,
  type HttpMethod,
  MAX_SERVICE_PAGES,
  nextPageUrl,
  type ServiceReply,
  type ServiceRequest,
  servicePages,
  serviceRequest,
} from "./httpClient.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { bearerAuthorization } from "./serviceToken.ts"
import type { GithubApiVersion } from "./types.ts"

/** One GitHub repository as makina reaches it; `token` is the secret itself and is never logged. */
interface GithubConnection {
  readonly apiUrl: string
  /** The REST API version asked for; absent, the one `defaultGithubApiVersion` names for `apiUrl`. */
  readonly apiVersion?: GithubApiVersion | undefined
  /** `owner/name`. */
  readonly repository: string
  readonly token: string
}

/** One listing read page by page; `truncated` when it stopped at the client's page cap. */
interface GithubListing {
  readonly items: readonly unknown[]
  readonly truncated: boolean
}

/** One repository's REST API; every path is relative to `/repos/<owner>/<name>`. */
interface GithubApi {
  readonly owner: string
  /** Connection base URL used to key per-repository caches without embedding tokens. */
  readonly cacheKey?: string
  /** The parsed body of one request's 2xx reply. */
  readonly send: (
    method: HttpMethod,
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ) => Promise<unknown>
  /** Every entry of a listing; `subject` names it in a failure ("the reviews of pull request 7"). */
  readonly list: (
    path: string,
    query: Readonly<Record<string, string>>,
    subject: string,
    signal: AbortSignal | undefined,
  ) => Promise<GithubListing>
  /** Conditional-ETag variant of {@link list} for high-frequency single-page polls such as sub-issues. */
  readonly listCached?: (
    path: string,
    query: Readonly<Record<string, string>>,
    subject: string,
    signal: AbortSignal | undefined,
  ) => Promise<GithubListing>
}

/** The service's name in every request and failure. */
const GITHUB = "GitHub"
/** The newest REST API version, which github.com serves (docs.github.com/en/rest/about-the-rest-api/api-versions). */
const GITHUB_API_VERSION: GithubApiVersion = "2026-03-10"
/**
 * The version every GitHub Enterprise Server serves: its documentation lists no later one, and a server
 * asked for a version it does not serve refuses the request with 400.
 */
const ENTERPRISE_SERVER_API_VERSION: GithubApiVersion = "2022-11-28"
/** The host of github.com's own API. */
const PUBLIC_API_HOST = "api.github.com"
/** The host a person signs in to for github.com, which is not the host its API is served from. */
const PUBLIC_HOST = "github.com"
/** The media type GitHub recommends in `Accept`. */
const GITHUB_MEDIA_TYPE = "application/vnd.github+json"
/** The user agent GitHub requires; generic, with no name or contact. */
const GITHUB_USER_AGENT = "makina"
/** Entries per listing page: GitHub's maximum `per_page`. */
const GITHUB_PAGE_SIZE = 100

/** `owner/name`: an account login, then a repository name other than `.` or `..`. */
const REPOSITORY_PATTERN =
  /^(?<owner>[A-Za-z0-9][A-Za-z0-9-]{0,38})\/(?<name>[A-Za-z0-9._-]{1,100})$/u
/** A repository name GitHub refuses, which would also change a URL's path. */
const DOT_NAMES: ReadonlySet<string> = new Set([".", ".."])
/** The trailing slashes of an API URL. */
const TRAILING_SLASHES = /\/+$/u
/** An issue or pull request number as text: digits only, no leading zero, within a safe integer. */
const NUMBER_TEXT = /^[1-9][0-9]{0,14}$/u
/** A time as GitHub writes it: ISO 8601 in UTC, so two such times compare as text. */
const GITHUB_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u

/** The owner and name of `owner/name`, refused when it is not one GitHub repository's full name. */
function repositoryParts(repository: string): { readonly owner: string; readonly name: string } {
  const groups = REPOSITORY_PATTERN.exec(repository)?.groups
  if (groups?.owner === undefined || groups.name === undefined || DOT_NAMES.has(groups.name)) {
    throw new Error(
      asRefusal(`the GitHub repository "${repository}" is not of the form owner/name`),
    )
  }
  return { owner: groups.owner, name: groups.name }
}

/**
 * The REST API version asked of the server at `apiUrl` when the settings name none: the newest of
 * github.com's own API, and of every other address the one a GitHub Enterprise Server serves. The
 * reply guards read both: the newer version only leaves fields out.
 */
function defaultGithubApiVersion(apiUrl: string): GithubApiVersion {
  if (URL.parse(apiUrl)?.hostname.toLowerCase() === PUBLIC_API_HOST) {
    return GITHUB_API_VERSION
  }
  return ENTERPRISE_SERVER_API_VERSION
}

/** The headers of every request: the credential, the media type, the API version and the user agent. */
function githubHeaders(connection: GithubConnection): Readonly<Record<string, string>> {
  return {
    [AUTHORIZATION_HEADER]: bearerAuthorization(connection.token),
    [ACCEPT_HEADER]: GITHUB_MEDIA_TYPE,
    [X_GITHUB_API_VERSION_HEADER]:
      connection.apiVersion ?? defaultGithubApiVersion(connection.apiUrl),
    [USER_AGENT_HEADER]: GITHUB_USER_AGENT,
  }
}

/** The request for a listing's following page, named by the reply's `Link` header. */
function followingPage(reply: ServiceReply, request: ServiceRequest): ServiceRequest | undefined {
  const url = nextPageUrl(reply)
  if (url === undefined) {
    return undefined
  }
  return { ...request, url }
}

/** The API of the repository `connection` names; refused when its repository is not `owner/name`. */
function githubApi(
  connection: GithubConnection,
  limits: HttpLimits = DEFAULT_HTTP_LIMITS,
): GithubApi {
  const { owner, name } = repositoryParts(connection.repository)
  const base = `${connection.apiUrl.replace(TRAILING_SLASHES, () => "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const headers = githubHeaders(connection)
  const request = (method: HttpMethod, url: string, signal: AbortSignal | undefined) => {
    const sent: ServiceRequest = { service: GITHUB, method, url, headers }
    if (signal === undefined) {
      return sent
    }
    return { ...sent, signal }
  }
  return {
    owner,
    cacheKey: base,
    send: async (method, path, body, signal) => {
      let sent = request(method, `${base}${path}`, signal)
      if (body !== undefined) {
        sent = { ...sent, body }
      }
      return (await serviceRequest(sent, limits)).body
    },
    list: async (path, query, subject, signal) => {
      const search = new URLSearchParams({ ...query, [PER_PAGE_KEY]: String(GITHUB_PAGE_SIZE) })
      const first = request("GET", `${base}${path}?${search.toString()}`, signal)
      const { pages, truncated } = await servicePages(first, followingPage, limits)
      return { items: pages.flatMap((page) => replyList(page.body, subject)), truncated }
    },
    listCached: (path, query, subject, signal) => {
      const search = new URLSearchParams({ ...query, [PER_PAGE_KEY]: String(GITHUB_PAGE_SIZE) })
      const first = request("GET", `${base}${path}?${search.toString()}`, signal)
      return listWithEtag(first, limits, {
        parsePage: (body) => replyList(body, subject),
        nextRequest: followingPage,
      })
    },
  }
}

/** The failure of a reply that lacks `what`, or holds it with the wrong type. */
function malformedReply(subject: string, what: string): HttpRequestError {
  return new HttpRequestError(GITHUB, "malformed", `${GITHUB} answered ${subject} without ${what}`)
}

function replyList(value: unknown, subject: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new HttpRequestError(
      GITHUB,
      "malformed",
      `${GITHUB} answered ${subject} with a page that is not a list`,
    )
  }
  return value
}

/** The failure of a listing that stopped at the client's page cap where every entry is needed. */
function truncatedListing(subject: string): HttpRequestError {
  return new HttpRequestError(
    GITHUB,
    "malformed",
    `${GITHUB} listed more than ${MAX_SERVICE_PAGES} pages of ${subject}, so they cannot all be read`,
  )
}

function replyRecord(value: unknown, subject: string, what: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw malformedReply(subject, what)
  }
  return value
}

function replyString(
  record: Record<string, unknown>,
  key: string,
  subject: string,
  what: string,
): string {
  const value = record[key]
  if (typeof value !== "string") {
    throw malformedReply(subject, what)
  }
  return value
}

/** A string field GitHub may send as null or leave out: undefined then. */
function optionalReplyString(
  record: Record<string, unknown>,
  key: string,
  subject: string,
  what: string,
): string | undefined {
  if (record[key] === null || record[key] === undefined) {
    return undefined
  }
  return replyString(record, key, subject, what)
}

function replyInteger(
  record: Record<string, unknown>,
  key: string,
  subject: string,
  what: string,
): number {
  const value = record[key]
  if (!isPositiveSafeInteger(value)) {
    throw malformedReply(subject, what)
  }
  return value
}

/** A time field in GitHub's ISO 8601 UTC form, the form that orders as text. */
function replyTime(
  record: Record<string, unknown>,
  key: string,
  subject: string,
  what: string,
): string {
  const value = replyString(record, key, subject, what)
  if (!GITHUB_TIME.test(value)) {
    throw malformedReply(subject, what)
  }
  return value
}

/** `number` when it is a positive whole number, so it can stand in a URL's path; refused otherwise. */
function githubNumber(number: number, noun: string): number {
  if (!isPositiveSafeInteger(number)) {
    throw new Error(
      asRefusal(`the GitHub ${noun} number ${String(number)} is not a positive whole number`),
    )
  }
  return number
}

/** The number a work item's key holds, refused unless the key is digits only. */
function githubKeyNumber(key: string, noun: string): number {
  if (!NUMBER_TEXT.test(key)) {
    throw new Error(asRefusal(`the GitHub ${noun} key "${key}" is not an ${noun} number`))
  }
  return Number(key)
}

export type { GithubApi, GithubConnection, GithubListing }
export {
  defaultGithubApiVersion,
  ENTERPRISE_SERVER_API_VERSION,
  GITHUB_API_VERSION,
  GITHUB_MEDIA_TYPE,
  GITHUB_USER_AGENT,
  githubApi,
  githubKeyNumber,
  githubNumber,
  malformedReply,
  optionalReplyString,
  PUBLIC_HOST,
  replyInteger,
  replyRecord,
  replyString,
  replyTime,
  truncatedListing,
}
