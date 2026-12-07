/**
 * A loopback Azure DevOps Repos for tests: one `Bun.serve` on 127.0.0.1 holding one repository's pull
 * requests, their comment threads and its branches in memory, and serving exactly the REST API
 * (version 7.0) endpoints the Azure DevOps forge (`packages/core/src/forgeAzure.ts`) calls, under
 * `/<collection>/<project>/_apis/git/repositories/<repository>`:
 *
 * - `GET  /pullrequests` (filters `searchCriteria.status` and `searchCriteria.sourceRefName`, paged
 *   by `$top` and `$skip`, newest first, answered as `{ count, value }`)
 * - `POST /pullrequests` (409 while an active one has the same branches; 400 for a branch the fake
 *   does not hold; the new request has no `lastMergeSourceCommit` yet and a `queued` merge status)
 * - `GET  /pullrequests/:id`
 * - `GET  /pullrequests/:id/threads`
 * - `POST /pullrequests/:id/threads` (a thread by `botUser`, with the status the body gives)
 * - `GET  /refs` (the branches, by the `filter` prefix)
 *
 * Project and repository names are URL-encoded as one segment each; any other path answers 404. A
 * request whose `Authorization` header is not the basic credential of `token` with no user name
 * answers 401. Every request is recorded in `requests`, the 401s included.
 *
 * ```ts
 * const azure = await fakeAzureRepos({ project: "My Project", repository: "name", token: "test-token" })
 * try {
 *   const forge = azureForge(azure.connection, ["ada@example.test"], FAKE_AZURE_LIMITS)
 *   const id = azure.addPullRequest({ sourceBranch: "plan/one" })
 *   const thread = azure.addThread(id, { author: ada, content: "Rename it" })
 *   azure.reply(id, thread, { author: ada, content: "Also here" })
 *   azure.setThreadStatus(id, thread, "closed")
 *   azure.complete(id, mergeCommit)
 * } finally {
 *   await azure.stop()
 * }
 * ```
 *
 * Other changes between calls: `abandon`, `setStatus`, `setHead`, `setMergeStatus`, `setBranch`,
 * `removeBranch`, `addSystemComment`, and `pullRequest(id)` and `thread(id, thread)` for the live
 * records. `intercept(handler)` lets a test answer requests itself (a malformed reply, a failure); a
 * handler answering undefined leaves the request to the fake, and `intercept(undefined)` removes it.
 */

import type { AzureRepositoryConnection } from "../src/azureApi.ts"
import { AUTHORIZATION_HEADER } from "../src/externalKeys.ts"
import type { HttpLimits } from "../src/httpClient.ts"
import { basicAuthorization } from "../src/serviceToken.ts"
import { routeFakeAzureRepos } from "./fakeAzureReposRoutes.ts"
import {
  type FakeAzureReposOptions,
  fakeAzureReposState,
  requestChanges,
  threadChanges,
} from "./fakeAzureReposState.ts"
import { FAST_LIMITS, UNAUTHORIZED } from "./httpServer.ts"

/** Cap on one reply's body in the fake's tests: room for a page of pull requests or threads. */
const FAKE_AZURE_MAX_BYTES = 262_144

/** Limits short enough that no test waits, with room for the fake's longer replies. */
const FAKE_AZURE_LIMITS: HttpLimits = { ...FAST_LIMITS, maxBytes: FAKE_AZURE_MAX_BYTES }

/** One request the fake received. */
interface FakeAzureReposRequest {
  readonly method: string
  /** The URL's raw path, the encoded project and repository included. */
  readonly path: string
  readonly query: Readonly<Record<string, string | undefined>>
  /** The parsed JSON body, or undefined without one. */
  readonly body: unknown
  readonly headers: Headers
}

/** What a test answers a request with itself, or undefined to leave it to the fake. */
type FakeAzureReposInterceptor = (request: FakeAzureReposRequest) => Response | undefined

function requestOf(request: Request, text: string): FakeAzureReposRequest {
  const url = new URL(request.url)
  let body: unknown
  if (text !== "") {
    body = JSON.parse(text)
  }
  return {
    method: request.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    body,
    headers: new Headers(request.headers),
  }
}

/** Start a loopback Azure DevOps for `options.repository`; stop it with `stop()`. */
function fakeAzureRepos(options: FakeAzureReposOptions) {
  const azure = fakeAzureReposState(options)
  const requests: FakeAzureReposRequest[] = []
  let interceptor: FakeAzureReposInterceptor | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const received = requestOf(request, await request.text())
      requests.push(received)
      if (received.headers.get(AUTHORIZATION_HEADER) !== basicAuthorization("", options.token)) {
        return Response.json({ message: "TF400813: not authorized" }, { status: UNAUTHORIZED })
      }
      return interceptor?.(received) ?? routeFakeAzureRepos(azure, received)
    },
  })
  const url = `http://127.0.0.1:${server.port}/${azure.options.collection}`
  const connection: AzureRepositoryConnection = {
    apiUrl: url,
    project: options.project,
    repository: options.repository,
    token: options.token,
  }
  return Promise.resolve({
    /** The collection's address. */
    url,
    /** The connection a forge under test uses. */
    connection,
    /** Every request received, in order. */
    requests,
    ...requestChanges(azure),
    ...threadChanges(azure),
    intercept: (handler: FakeAzureReposInterceptor | undefined): void => {
      interceptor = handler
    },
    stop: (): Promise<void> => server.stop(true),
  })
}

type FakeAzureRepos = Awaited<ReturnType<typeof fakeAzureRepos>>

/** Run `body` against a fresh fake Azure DevOps, and stop it afterwards. */
async function withFakeAzureRepos<T>(
  options: FakeAzureReposOptions,
  body: (azure: FakeAzureRepos) => Promise<T>,
): Promise<T> {
  const azure = await fakeAzureRepos(options)
  try {
    return await body(azure)
  } finally {
    await azure.stop()
  }
}

export type { FakeAzureRepos, FakeAzureReposInterceptor, FakeAzureReposRequest }
export { FAKE_AZURE_LIMITS, fakeAzureRepos, withFakeAzureRepos }
