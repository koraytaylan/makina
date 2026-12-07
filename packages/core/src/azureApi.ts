/**
 * Azure DevOps' REST API as the Azure forge and work source reach it: a project's URLs, the requests
 * that carry a personal access token, offset paging, and the guards of a pull request number and a work
 * item id.
 */
import { asRefusal } from "./errorMessage.ts"
import { AUTHORIZATION_HEADER, USER_AGENT_HEADER } from "./externalKeys.ts"
import {
  type HttpLimits,
  MAX_SERVICE_PAGES,
  type ServiceRequest,
  servicePages,
  serviceRequest,
} from "./httpClient.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { basicAuthorization } from "./serviceToken.ts"

/** One Azure DevOps project as makina reaches it; `token` is the secret itself and is never logged. */
interface AzureConnection {
  /**
   * The collection's address: `https://dev.azure.com/<organization>` or
   * `https://<organization>.visualstudio.com`, or a server's `https://<host>/<path>/<collection>`.
   */
  readonly apiUrl: string
  readonly project: string
  /** A personal access token, sent as the password of a basic credential with no user name. */
  readonly token: string
}

/** One Git repository of a project. */
interface AzureRepositoryConnection extends AzureConnection {
  readonly repository: string
}

/** One request's reach: the connection, the HTTP bounds every request to it keeps, and the caller's signal. */
interface AzureCall<Connection extends AzureConnection = AzureConnection> {
  readonly connection: Connection
  readonly limits: HttpLimits | undefined
  readonly signal: AbortSignal | undefined
}

/** The service's name in a failure and a notice. */
const AZURE_SERVICE = "Azure DevOps"
/** The generic client name every request carries, naming no person and no contact. */
const USER_AGENT = "makina"
/**
 * The REST API version every request asks for. Azure DevOps Services and Azure DevOps Server 2022
 * serve it, and a reply guard reads nothing a newer version added.
 */
const AZURE_API_VERSION = "7.0"
/** The query parameter that names it. */
const API_VERSION_PARAMETER = "api-version"
/** Entries per page of a listing that pages by offset. */
const PAGE_SIZE = 100
/** The query parameters a listing pages by. */
const TOP_PARAMETER = "$top"
const SKIP_PARAMETER = "$skip"
/** The media type of a JSON Patch document, which a work item update is sent as. */
const JSON_PATCH_MEDIA_TYPE = "application/json-patch+json"
/** What replaces the token in a failure's message. */
const REDACTED = "[redacted]"
/** Trailing slashes of a collection address. */
const TRAILING_SLASHES = /\/+$/u
/** A work item id as a work item key holds it: digits only, no leading zero, within a safe integer. */
const ID_TEXT = /^[1-9][0-9]{0,14}$/u

/** `number` when it is a positive safe integer, the only shape a pull request id has; refused otherwise. */
function pullRequestId(number: number): number {
  if (!isPositiveSafeInteger(number)) {
    throw new Error(
      asRefusal(
        `the Azure DevOps pull request number ${String(number)} is not a positive whole number`,
      ),
    )
  }
  return number
}

/** The id a work item key holds, refused unless the key is digits only, so it can stand in a URL's path. */
function workItemId(key: string): number {
  if (!ID_TEXT.test(key)) {
    throw new Error(asRefusal(`the Azure DevOps work item key "${key}" is not a work item id`))
  }
  return Number(key)
}

/** The address of the project under its collection, with its name as one encoded path segment. */
function projectAddress(connection: AzureConnection): string {
  const root = connection.apiUrl.replace(TRAILING_SLASHES, () => "")
  return `${root}/${encodeURIComponent(connection.project)}`
}

/** The address of a repository's page in the web interface, under its project. */
function repositoryAddress(connection: AzureRepositoryConnection): string {
  return `${projectAddress(connection)}/_git/${encodeURIComponent(connection.repository)}`
}

/** The URL of `path` under the project's `_apis`, asking for {@link AZURE_API_VERSION}, with `query`. */
function azureUrl(
  connection: AzureConnection,
  path: string,
  query: Readonly<Record<string, string>> = {},
): string {
  const url = new URL(`${projectAddress(connection)}/_apis${path}`)
  for (const [name, value] of Object.entries(query)) {
    url.searchParams.set(name, value)
  }
  url.searchParams.set(API_VERSION_PARAMETER, AZURE_API_VERSION)
  return url.href
}

/** The URL of `path` under one repository's `_apis/git/repositories/<name>`. */
function repositoryUrl(
  connection: AzureRepositoryConnection,
  path: string,
  query: Readonly<Record<string, string>> = {},
): string {
  const repository = encodeURIComponent(connection.repository)
  return azureUrl(connection, `/git/repositories/${repository}${path}`, query)
}

function azureRequest(
  call: AzureCall,
  method: "GET" | "POST" | "PATCH",
  url: string,
  payload: { readonly body?: unknown; readonly contentType?: string } = {},
): ServiceRequest {
  const headers = {
    [AUTHORIZATION_HEADER]: basicAuthorization("", call.connection.token),
    [USER_AGENT_HEADER]: USER_AGENT,
  }
  return { service: AZURE_SERVICE, method, url, headers, ...payload, signal: call.signal }
}

/**
 * The result of `run`, with the token removed from a failure's message. The client removes every header
 * value from the service's own words, but the header holds the token only encoded, so a service that
 * quotes the token as it was given would not be caught there.
 */
async function withoutToken<T>(call: AzureCall, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw redactedFailure(error, call.connection.token)
  }
}

/** `error` itself, or a copy of it without `token` in its message when it is a service failure that quotes it. */
function redactedFailure(error: unknown, token: string): unknown {
  if (!(error instanceof HttpRequestError && token !== "" && error.message.includes(token))) {
    return error
  }
  const message = error.message.split(token).join(REDACTED)
  return new HttpRequestError(error.service, error.kind, message, error.status)
}

/** The JSON body of `GET url`. */
function azureGet(call: AzureCall, url: string): Promise<unknown> {
  return withoutToken(
    call,
    async () => (await serviceRequest(azureRequest(call, "GET", url), call.limits)).body,
  )
}

/** The JSON body of `POST url` with `body`. */
function azurePost(call: AzureCall, url: string, body: unknown): Promise<unknown> {
  return withoutToken(
    call,
    async () => (await serviceRequest(azureRequest(call, "POST", url, { body }), call.limits)).body,
  )
}

/** The JSON body of `PATCH url` with the JSON Patch document `operations`. */
function azurePatch(
  call: AzureCall,
  url: string,
  operations: readonly unknown[],
): Promise<unknown> {
  const request = azureRequest(call, "PATCH", url, {
    body: operations,
    contentType: JSON_PATCH_MEDIA_TYPE,
  })
  return withoutToken(call, async () => (await serviceRequest(request, call.limits)).body)
}

/** The failure of a reply about `subject` that lacks what `missing` names. */
function replyFailure(subject: string, missing: string): Error {
  return new Error(`${AZURE_SERVICE} answered ${subject} ${missing}`)
}

/** The entries of one page, `{ "count": n, "value": [...] }`, or the failure naming the listing. */
function pageEntries(body: unknown, listing: string): readonly unknown[] {
  if (!(isPlainRecord(body) && Array.isArray(body.value))) {
    throw replyFailure(listing, "with a page that is not a list")
  }
  return body.value
}

/**
 * Every entry of the listing at `url`, paged by `$top` and `$skip` until a page is not full. A listing
 * longer than the client's page cap fails rather than answer part of it, and so does a page that is not
 * a list.
 */
async function azureList(
  call: AzureCall,
  url: string,
  listing: string,
): Promise<readonly unknown[]> {
  const first = new URL(url)
  first.searchParams.set(TOP_PARAMETER, String(PAGE_SIZE))
  first.searchParams.set(SKIP_PARAMETER, "0")
  const { pages, truncated } = await withoutToken(call, () =>
    servicePages(
      azureRequest(call, "GET", first.href),
      (reply, request) => {
        if (pageEntries(reply.body, listing).length < PAGE_SIZE) {
          return
        }
        const next = new URL(request.url)
        const skipped = Number(next.searchParams.get(SKIP_PARAMETER)) + PAGE_SIZE
        next.searchParams.set(SKIP_PARAMETER, String(skipped))
        return { ...request, url: next.href }
      },
      call.limits,
    ),
  )
  if (truncated) {
    throw new Error(`${AZURE_SERVICE} listed ${listing} on more than ${MAX_SERVICE_PAGES} pages`)
  }
  return pages.flatMap((page) => pageEntries(page.body, listing))
}

export type { AzureCall, AzureConnection, AzureRepositoryConnection }
export {
  AZURE_API_VERSION,
  AZURE_SERVICE,
  azureGet,
  azureList,
  azurePatch,
  azurePost,
  azureUrl,
  pageEntries,
  projectAddress,
  pullRequestId,
  replyFailure,
  repositoryAddress,
  repositoryUrl,
  TOP_PARAMETER,
  workItemId,
}
