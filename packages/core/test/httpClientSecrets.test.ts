import { expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { PRIVATE_TOKEN_HEADER } from "../src/externalKeys.ts"
import {
  type HttpMethod,
  nextPageUrl,
  type ServiceRequest,
  servicePages,
  serviceRequest,
} from "../src/httpClient.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { basicAuthorization, bearerAuthorization } from "../src/serviceToken.ts"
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

const BARE_TOKEN = "bare-token-1234567890"
const ACCOUNT = "ada@example.com"

/** A handler that refuses every request and quotes the credential bare, as a gateway may, beside its account. */
function bareQuotingHandler(request: Request): Response {
  const [scheme, credential = ""] = (request.headers.get("authorization") ?? "").split(" ")
  let account = ""
  let token = request.headers.get(PRIVATE_TOKEN_HEADER) ?? credential
  if (scheme === "Basic") {
    const pair = Buffer.from(credential, "base64").toString("utf8")
    account = pair.slice(0, pair.indexOf(":"))
    token = pair.slice(pair.indexOf(":") + 1)
  }
  return jsonReply({ message: `token ${token} of '${account}' is expired` }, UNAUTHORIZED)
}

/** A handler that refuses every request and quotes its `Authorization` credential as sent, without the scheme. */
function encodedQuotingHandler(request: Request): Response {
  const [, credential = ""] = (request.headers.get("authorization") ?? "").split(" ")
  return jsonReply({ message: `credential ${credential} is rejected` }, UNAUTHORIZED)
}

function refusalWith(
  headers: Readonly<Record<string, string>>,
  handler: (request: Request) => Response = bareQuotingHandler,
): Promise<unknown> {
  return withService(handler, (service) =>
    rejectionOf(
      serviceRequest(
        { service: "Jira", method: "GET", url: service.url("/bare"), headers },
        FAST_LIMITS,
      ),
      "bare",
    ),
  )
}

function refusalOf(authorization: string): Promise<unknown> {
  return refusalWith({ authorization })
}

test("a token the service quotes bare is redacted, whether it was sent as a Bearer or a Basic credential", async () => {
  const bearer = await refusalOf(bearerAuthorization(BARE_TOKEN))
  expect((bearer as Error).message).toBe(
    "Jira refused GET /bare with 401: token [redacted] of '' is expired",
  )
  const basic = await refusalOf(basicAuthorization(ACCOUNT, BARE_TOKEN))
  expect((basic as Error).message).toBe(
    `Jira refused GET /bare with 401: token [redacted] of '${ACCOUNT}' is expired`,
  )
  const encoded = await refusalWith(
    { authorization: basicAuthorization(ACCOUNT, BARE_TOKEN) },
    encodedQuotingHandler,
  )
  expect((encoded as Error).message).toBe(
    "Jira refused GET /bare with 401: credential [redacted] is rejected",
  )
  const header = await refusalWith({ [PRIVATE_TOKEN_HEADER]: BARE_TOKEN })
  expect((header as Error).message).toBe(
    "Jira refused GET /bare with 401: token [redacted] of '' is expired",
  )
})

test("a Basic credential's user name that is no e-mail address is redacted too, as a token sent in its place would be", async () => {
  const error = await refusalOf(basicAuthorization(BARE_TOKEN, "x-oauth-basic"))
  expect((error as Error).message).toBe(
    "Jira refused GET /bare with 401: token [redacted] of '[redacted]' is expired",
  )
})

test("a credential too short to remove without removing ordinary words withholds the service's message", async () => {
  const bearer = await refusalOf(bearerAuthorization("e"))
  expect((bearer as Error).message).toBe("Jira refused GET /bare with 401")
  const basic = await refusalOf(basicAuthorization("", "e"))
  expect((basic as Error).message).toBe("Jira refused GET /bare with 401")
  const header = await refusalWith({ [PRIVATE_TOKEN_HEADER]: "abc" })
  expect((header as Error).message).toBe("Jira refused GET /bare with 401")
})
