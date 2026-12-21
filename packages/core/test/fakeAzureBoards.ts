/**
 * A loopback Azure Boards for tests: one `Bun.serve` on 127.0.0.1 holding one project's work items in
 * memory and serving exactly the REST API 7.0 endpoints the work source
 * (`packages/core/src/sourceAzure.ts`) calls, under `/<organization>/<project>/_apis`:
 *
 * - `POST  /wit/wiql?$top=n` (the WIQL the source emits, evaluated by `fakeAzureBoardsWiql.ts`, which
 *   refuses any clause it does not know; answers `{workItems: [{id, url}]}`, oldest first)
 * - `POST  /wit/workitemsbatch` (`{ids, fields, errorPolicy}`, at most 200 ids; a missing id is a null
 *   entry under `errorPolicy: "omit"`, else a 404)
 * - `GET   /wit/workitems/:id?fields=...`
 * - `PATCH /wit/workitems/:id` (a JSON Patch document of `add` operations on `System.History`, which
 *   appends an entry, and `System.State`, which moves to a state of `options.states` or answers 400)
 *
 * Every request must ask for `api-version=7.0`. A request whose `Authorization` is not the basic
 * credential of `token` is refused as the hosted service refuses it (`refusedToken` of
 * `fakeAzureRepos.ts`). Every request is recorded in `requests`, the refusals included.
 * `intercept(handler)` lets a test answer requests itself (a malformed reply, a failure, a change made
 * between two calls); a handler answering undefined leaves the request to the fake.
 *
 * ```ts
 * await withFakeAzureBoards({ project: "Widgets", token: "test-token" }, async (azure) => {
 *   const id = azure.addWorkItem({ title: "Add a widget", tags: ["makina"] })
 *   const source = azureSource(azure.connection, { labels: ["makina"] }, FAKE_AZURE_BOARDS_LIMITS)
 *   expect((await source.items()).map((item) => item.key)).toEqual([String(id)])
 * })
 * ```
 */

import type { AzureConnection } from "../src/azureApi.ts"
import { AUTHORIZATION_HEADER } from "../src/externalKeys.ts"
import type { HttpLimits } from "../src/httpClient.ts"
import { basicAuthorization } from "../src/serviceToken.ts"
import { routeFakeAzureBoards } from "./fakeAzureBoardsRoutes.ts"
import {
  type FakeAzureBoardsOptions,
  fakeAzureBoardsState,
  workItemChanges,
} from "./fakeAzureBoardsState.ts"
import { refusedToken } from "./fakeAzureRepos.ts"
import { FAST_LIMITS } from "./httpServer.ts"

/** Cap on one reply's body in the fake's tests: room for a batch of 200 work items. */
const FAKE_AZURE_BOARDS_MAX_BYTES = 1_048_576

/** Limits short enough that no test waits, with room for the fake's longer replies. */
const FAKE_AZURE_BOARDS_LIMITS: HttpLimits = {
  ...FAST_LIMITS,
  maxBytes: FAKE_AZURE_BOARDS_MAX_BYTES,
}

/** One request the fake received. */
interface FakeAzureRequest {
  readonly method: string
  /** The URL's raw path. */
  readonly path: string
  readonly query: Readonly<Record<string, string | undefined>>
  /** The parsed JSON body, or undefined without one. */
  readonly body: unknown
  readonly headers: Headers
}

/** What a test answers a request with itself, or undefined to leave it to the fake. */
type FakeAzureInterceptor = (
  request: FakeAzureRequest,
) => Response | undefined | Promise<Response | undefined>

function requestOf(request: Request, text: string): FakeAzureRequest {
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

/** Start a loopback Azure Boards for `options.project`; stop it with `stop()`. */
function fakeAzureBoards(options: FakeAzureBoardsOptions) {
  const azure = fakeAzureBoardsState(options)
  const requests: FakeAzureRequest[] = []
  let interceptor: FakeAzureInterceptor | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const received = requestOf(request, await request.text())
      requests.push(received)
      if (received.headers.get(AUTHORIZATION_HEADER) !== basicAuthorization("", options.token)) {
        return refusedToken(received.headers)
      }
      return (
        (await interceptor?.(received)) ??
        routeFakeAzureBoards(azure, received, new URL(request.url))
      )
    },
  })
  const connection: AzureConnection = {
    apiUrl: `http://127.0.0.1:${server.port}/${azure.options.organization}`,
    project: options.project,
    token: options.token,
  }
  return Promise.resolve({
    /** The connection a source under test uses. */
    connection,
    /** Every request received, in order. */
    requests,
    ...workItemChanges(azure),
    intercept: (handler: FakeAzureInterceptor | undefined): void => {
      interceptor = handler
    },
    stop: (): Promise<void> => server.stop(true),
  })
}

type FakeAzureBoards = Awaited<ReturnType<typeof fakeAzureBoards>>

/** Run `body` against a fresh fake Azure Boards, and stop it afterwards. */
async function withFakeAzureBoards<T>(
  options: FakeAzureBoardsOptions,
  body: (azure: FakeAzureBoards) => Promise<T>,
): Promise<T> {
  const azure = await fakeAzureBoards(options)
  try {
    return await body(azure)
  } finally {
    await azure.stop()
  }
}

export type { FakeAzureBoards, FakeAzureInterceptor, FakeAzureRequest }
export { FAKE_AZURE_BOARDS_LIMITS, fakeAzureBoards, withFakeAzureBoards }
