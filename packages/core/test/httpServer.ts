/** A loopback service for the HTTP client's tests: one `Bun.serve` on 127.0.0.1, stopped after its test. */
import type { HttpLimits } from "../src/httpClient.ts"

/**
 * Limits under which no test waits: retry delays are milliseconds, and an attempt's deadline is seconds, which no
 * loopback reply passes even on a loaded machine. A test about a deadline sets its own short `timeoutMs`.
 */
export const FAST_LIMITS: HttpLimits = {
  timeoutMs: 5000,
  maxBytes: 1024,
  attempts: 4,
  backoffMs: 1,
}

/** The HTTP statuses the tests answer with, by their RFC 9110 names. */
export const OK = 200
export const CREATED = 201
export const NO_CONTENT = 204
export const MOVED_PERMANENTLY = 301
export const FOUND = 302
export const BAD_REQUEST = 400
export const UNAUTHORIZED = 401
export const FORBIDDEN = 403
export const NOT_FOUND = 404
export const UNPROCESSABLE_CONTENT = 422
export const TOO_MANY_REQUESTS = 429
export const BAD_GATEWAY = 502
export const SERVICE_UNAVAILABLE = 503
export const GATEWAY_TIMEOUT = 504

/** One request the service received, copied when it arrived. */
export interface ReceivedRequest {
  readonly method: string
  /** The URL's path and query. */
  readonly target: string
  readonly headers: Headers
  readonly body: string
}

export interface LoopbackService {
  /** The absolute URL of `path` on this service. */
  readonly url: (path: string) => string
  /** The requests the service received, in order. */
  readonly requests: ReceivedRequest[]
  /** A promise that settles only when the service stops, for a handler that never answers. */
  readonly held: () => Promise<void>
  readonly port: number
}

/** Run `body` against a loopback service answering with `handler`, and stop the service afterwards. */
export async function withService<T>(
  handler: (request: Request, service: LoopbackService) => Response | Promise<Response>,
  body: (service: LoopbackService) => Promise<T>,
): Promise<T> {
  let release = (): void => undefined
  const stopped = new Promise<void>((resolve) => {
    release = resolve
  })
  const requests: ReceivedRequest[] = []
  const service: LoopbackService = {
    url: (path) => `http://127.0.0.1:${server.port}${path}`,
    requests,
    held: () => stopped,
    get port() {
      return server.port ?? 0
    },
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      requests.push({
        method: request.method,
        target: `${url.pathname}${url.search}`,
        headers: new Headers(request.headers),
        body: await request.text(),
      })
      return handler(request, service)
    },
  })
  try {
    return await body(service)
  } finally {
    release()
    await server.stop(true)
  }
}

/** The rejection of `promise`, or a failure naming `label` when it fulfils. */
export async function rejectionOf(promise: Promise<unknown>, label: string): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error(`${label} fulfilled where a failure was expected`)
}

/** A JSON reply with `status`, `body` and `headers`. */
export function jsonReply(
  body: unknown,
  status = OK,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}
