import { expect, test } from "bun:test"
import {
  type HttpMethod,
  nextPageUrl,
  type ServiceRequest,
  servicePages,
  serviceRequest,
} from "../src/httpClient.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import {
  BAD_REQUEST,
  FAST_LIMITS,
  FOUND,
  jsonReply,
  OK,
  rejectionOf,
  UNAUTHORIZED,
  withService,
} from "./httpServer.ts"

const TOKEN = "test-token"
const QUERY_SECRET = "query-secret"
/** Bytes past FAST_LIMITS.maxBytes, for an oversized reply. */
const OVERSIZED_BYTES = 4096

function secretRequest(url: string, method: HttpMethod = "GET"): ServiceRequest {
  return { service: "GitHub", method, url, headers: { authorization: `Bearer ${TOKEN}` } }
}

/** Every text a failure exposes: its string, message, own properties and cause. */
function exposedTexts(error: unknown): string {
  const record = error as Record<string, unknown>
  const own = Object.fromEntries(Object.getOwnPropertyNames(error).map((key) => [key, record[key]]))
  const { message, cause } = error as Error
  return [String(error), message, JSON.stringify(own), String(cause), JSON.stringify(cause)].join(
    "\n",
  )
}

/** A handler whose every answer echoes the request's token and query back in its own words. */
function echoingHandler(request: Request): Response | Promise<Response> {
  const url = new URL(request.url)
  const echo = `token ${request.headers.get("authorization")} query ${url.search}`
  switch (url.pathname) {
    case "/status":
      return jsonReply({ message: echo }, UNAUTHORIZED)
    case "/jira":
      return jsonReply({ errorMessages: [echo] }, BAD_REQUEST)
    case "/redirect":
      return new Response(null, {
        status: FOUND,
        headers: { location: `https://elsewhere.test/${url.search}` },
      })
    case "/oversize":
      return Response.json(echo.repeat(OVERSIZED_BYTES))
    case "/malformed":
      return new Response(`<html>${echo}</html>`)
    case "/timeout":
      return new Promise<Response>(() => undefined)
    case "/pages":
      return jsonReply([], OK, {
        link: `<https://elsewhere.test/pages?secret=${QUERY_SECRET}>; rel="next"`,
      })
    default:
      return jsonReply([], OK, { link: `<${url.href}>; rel="next"` })
  }
}

/** A loopback port nothing listens on any more, for a refused connection. */
const CLOSED_PORT = await withService(
  () => jsonReply({}),
  async (service) => service.port,
)

type Scenario = (base: string) => Promise<unknown>

const SCENARIOS: readonly (readonly [string, Scenario])[] = [
  [
    "status",
    (base) => serviceRequest(secretRequest(`${base}/status?secret=${QUERY_SECRET}`), FAST_LIMITS),
  ],
  [
    "jira status",
    (base) => serviceRequest(secretRequest(`${base}/jira?secret=${QUERY_SECRET}`), FAST_LIMITS),
  ],
  [
    "redirect",
    (base) => serviceRequest(secretRequest(`${base}/redirect?secret=${QUERY_SECRET}`), FAST_LIMITS),
  ],
  [
    "oversize",
    (base) => serviceRequest(secretRequest(`${base}/oversize?secret=${QUERY_SECRET}`), FAST_LIMITS),
  ],
  [
    "malformed",
    (base) =>
      serviceRequest(secretRequest(`${base}/malformed?secret=${QUERY_SECRET}`), FAST_LIMITS),
  ],
  [
    "timeout",
    (base) =>
      serviceRequest(secretRequest(`${base}/timeout?secret=${QUERY_SECRET}`), {
        ...FAST_LIMITS,
        timeoutMs: 20,
        attempts: 1,
      }),
  ],
  [
    "network",
    () =>
      serviceRequest(
        secretRequest(`http://127.0.0.1:${CLOSED_PORT}/x?secret=${QUERY_SECRET}`, "POST"),
        FAST_LIMITS,
      ),
  ],
  [
    "insecure",
    () =>
      serviceRequest(secretRequest(`http://example.test/x?secret=${QUERY_SECRET}`), FAST_LIMITS),
  ],
  [
    "user info",
    () =>
      serviceRequest(
        secretRequest(`https://user:${TOKEN}@example.test/x?secret=${QUERY_SECRET}`),
        FAST_LIMITS,
      ),
  ],
  [
    "cross-origin page",
    (base) =>
      servicePages(
        secretRequest(`${base}/pages?secret=${QUERY_SECRET}`),
        (reply, request) => ({ ...request, url: nextPageUrl(reply) ?? "" }),
        FAST_LIMITS,
      ),
  ],
  [
    "repeated page",
    (base) =>
      servicePages(
        secretRequest(`${base}/repeat?secret=${QUERY_SECRET}`),
        (reply, request) => ({ ...request, url: nextPageUrl(reply) ?? "" }),
        FAST_LIMITS,
      ),
  ],
]

test.each(SCENARIOS)(
  "a %s failure holds neither the token nor the query string",
  async (name, scenario) => {
    await withService(echoingHandler, async (service) => {
      const error = await rejectionOf(scenario(service.url("")), name)
      const texts = exposedTexts(error)
      expect(error).toBeInstanceOf(HttpRequestError)
      expect(texts).not.toContain(TOKEN)
      expect(texts).not.toContain(QUERY_SECRET)
    })
  },
)

test("an echoed token is redacted from the quoted service message, which is still quoted", async () => {
  await withService(echoingHandler, async (service) => {
    const error = await rejectionOf(
      serviceRequest(
        secretRequest(`${service.url("/status")}?secret=${QUERY_SECRET}`),
        FAST_LIMITS,
      ),
      "status",
    )
    expect((error as Error).message).toBe(
      "GitHub refused GET /status with 401: token [redacted] query ?[redacted]",
    )
  })
})
