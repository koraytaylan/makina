import { expect, test } from "bun:test"
import {
  type HttpMethod,
  MAX_SERVICE_WAIT_MS,
  type ServiceRequest,
  serviceRequest,
} from "../src/httpClient.ts"
import { MS_PER_SECOND } from "../src/httpReply.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import {
  BAD_GATEWAY,
  BAD_REQUEST,
  FAST_LIMITS,
  FORBIDDEN,
  GATEWAY_TIMEOUT,
  jsonReply,
  rejectionOf,
  SERVICE_UNAVAILABLE,
  TOO_MANY_REQUESTS,
  withService,
} from "./httpServer.ts"
import { within } from "./timing.ts"

/** A backoff no test may wait for: a test that took it would time out instead of passing. */
const UNWAITABLE_BACKOFF_MS = 60_000
/** How long a test lets a request that must not wait settle. */
const PROMPT_MS = 1000
/** The retried statuses. */
const RETRIED = [TOO_MANY_REQUESTS, BAD_GATEWAY, SERVICE_UNAVAILABLE, GATEWAY_TIMEOUT]
/** Failures before the attempt that succeeds, in the third-attempt test. */
const FAILURES_BEFORE_THIRD = 2
/** The attempts a capped request makes. */
const CAPPED_ATTEMPTS = 3
/** A deadline the held handler always passes. */
const SHORT_TIMEOUT_MS = 20
/** The backoff before a refused connection's retry, longer than the pause before the service listens. */
const REFUSED_BACKOFF_MS = 100
/** The pause before the service starts listening, after the first attempt was refused. */
const LISTEN_AFTER_MS = 20
/** The time a failure says the service allows the next request. */
const ALLOWED_AT = /allows the next request at (?<at>\S+)$/u
/** A remaining rate limit that is not spent. */
const REMAINING_REQUESTS = "12"

function request(url: string, method: HttpMethod = "GET"): ServiceRequest {
  return { service: "GitLab", method, url, headers: {} }
}

/** A handler that answers `failures` with `status` and then succeeds. */
function failingThenOk(status: number, failures: number, headers: Record<string, string> = {}) {
  let answered = 0
  return (): Response => {
    answered += 1
    if (answered <= failures) {
      return jsonReply({ message: "busy" }, status, headers)
    }
    return jsonReply({ ok: true })
  }
}

test.each(RETRIED)("a GET answered %d twice succeeds on its third attempt", async (status) => {
  await withService(failingThenOk(status, FAILURES_BEFORE_THIRD), async (service) => {
    const reply = await serviceRequest(request(service.url("/x")), FAST_LIMITS)
    expect(reply.body).toEqual({ ok: true })
    expect(service.requests).toHaveLength(FAILURES_BEFORE_THIRD + 1)
  })
})

test("the attempts cap is honored: the last status failure is the error", async () => {
  await withService(
    failingThenOk(SERVICE_UNAVAILABLE, Number.POSITIVE_INFINITY),
    async (service) => {
      const error = await rejectionOf(
        serviceRequest(request(service.url("/x")), { ...FAST_LIMITS, attempts: CAPPED_ATTEMPTS }),
        "capped",
      )
      expect(error).toMatchObject({ kind: "status", status: SERVICE_UNAVAILABLE })
      expect((error as Error).message).toBe("GitLab refused GET /x with 503: busy")
      expect(service.requests).toHaveLength(CAPPED_ATTEMPTS)
    },
  )
})

test("a 4xx other than a rate limit is the service's answer and is not retried", async () => {
  await withService(failingThenOk(BAD_REQUEST, 1), async (service) => {
    const error = await rejectionOf(serviceRequest(request(service.url("/x")), FAST_LIMITS), "400")
    expect(error).toMatchObject({ kind: "status", status: BAD_REQUEST })
    expect(service.requests).toHaveLength(1)
  })
})

test("a Retry-After in seconds replaces the backoff", async () => {
  await withService(
    failingThenOk(TOO_MANY_REQUESTS, 1, { "retry-after": "0" }),
    async (service) => {
      const limits = { ...FAST_LIMITS, backoffMs: UNWAITABLE_BACKOFF_MS }
      const reply = await within(
        serviceRequest(request(service.url("/x")), limits),
        "retry",
        PROMPT_MS,
      )
      expect(reply.body).toEqual({ ok: true })
      expect(service.requests).toHaveLength(2)
    },
  )
})

test("a Retry-After past the cap fails at once and says when the service allows the next request", async () => {
  const seconds = MAX_SERVICE_WAIT_MS / MS_PER_SECOND + 1
  await withService(
    failingThenOk(TOO_MANY_REQUESTS, 1, { "retry-after": `${seconds}` }),
    async (service) => {
      const before = Date.now()
      const error = await within(
        rejectionOf(serviceRequest(request(service.url("/x")), FAST_LIMITS), "capped wait"),
        "capped wait",
        PROMPT_MS,
      )
      const allowed = ALLOWED_AT.exec((error as Error).message)?.groups?.at
      expect(error).toMatchObject({ kind: "status", status: TOO_MANY_REQUESTS })
      expect(Date.parse(allowed ?? "") - before).toBeGreaterThanOrEqual(MAX_SERVICE_WAIT_MS)
      expect(service.requests).toHaveLength(1)
    },
  )
})

test("GitHub's spent primary rate limit (403, remaining 0) waits until its reset and retries", async () => {
  const reset = `${Math.floor(Date.now() / MS_PER_SECOND)}`
  const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }
  await withService(failingThenOk(FORBIDDEN, 1, headers), async (service) => {
    const limits = { ...FAST_LIMITS, backoffMs: UNWAITABLE_BACKOFF_MS }
    const reply = await within(
      serviceRequest(request(service.url("/x")), limits),
      "reset",
      PROMPT_MS,
    )
    expect(reply.body).toEqual({ ok: true })
    expect(service.requests).toHaveLength(2)
  })
})

test("a 403 that is not a spent rate limit is not retried", async () => {
  await withService(
    failingThenOk(FORBIDDEN, 1, { "x-ratelimit-remaining": REMAINING_REQUESTS }),
    async (service) => {
      const error = await rejectionOf(
        serviceRequest(request(service.url("/x")), FAST_LIMITS),
        "403",
      )
      expect(error).toMatchObject({ kind: "status", status: FORBIDDEN })
      expect(service.requests).toHaveLength(1)
    },
  )
})

test("a caller's abort during the backoff rejects at once with its reason", async () => {
  const controller = new AbortController()
  const reason = new Error("caller stopped")
  await withService(
    () => {
      setTimeout(() => controller.abort(reason), 1)
      return jsonReply({ message: "busy" }, SERVICE_UNAVAILABLE)
    },
    async (service) => {
      const limits = { ...FAST_LIMITS, backoffMs: UNWAITABLE_BACKOFF_MS }
      const pending = serviceRequest(
        { ...request(service.url("/x")), signal: controller.signal },
        limits,
      )
      const error = await within(rejectionOf(pending, "aborted"), "aborted", PROMPT_MS)
      expect(error).toBe(reason)
      expect(service.requests).toHaveLength(1)
    },
  )
})

test("a POST is not retried after a timeout, which may have reached the service", async () => {
  await withService(
    async (_request, service) => {
      await service.held()
      return jsonReply({})
    },
    async (service) => {
      const limits = { ...FAST_LIMITS, timeoutMs: SHORT_TIMEOUT_MS }
      const error = await rejectionOf(
        serviceRequest(request(service.url("/x"), "POST"), limits),
        "post",
      )
      expect(error).toBeInstanceOf(HttpRequestError)
      expect(error).toMatchObject({ kind: "timeout" })
      expect(service.requests).toHaveLength(1)
    },
  )
})

test.each([
  ["POST", BAD_GATEWAY],
  ["POST", GATEWAY_TIMEOUT],
  ["PATCH", BAD_GATEWAY],
  ["PATCH", GATEWAY_TIMEOUT],
] as const)(
  "a %s is not retried after a %d, which may have reached the service",
  async (method, status) => {
    await withService(failingThenOk(status, 1), async (service) => {
      const error = await rejectionOf(
        serviceRequest(request(service.url("/x"), method), FAST_LIMITS),
        "gateway failure",
      )
      expect(error).toMatchObject({ kind: "status", status })
      expect(service.requests).toHaveLength(1)
    })
  },
)

test.each([TOO_MANY_REQUESTS, SERVICE_UNAVAILABLE])(
  "a POST is retried after a %d, which proves the service did not act",
  async (status) => {
    await withService(failingThenOk(status, 1), async (service) => {
      const reply = await serviceRequest(request(service.url("/x"), "POST"), FAST_LIMITS)
      expect(reply.body).toEqual({ ok: true })
      expect(service.requests).toHaveLength(2)
    })
  },
)

test("a POST whose connection was refused is retried and reaches the service once it listens", async () => {
  const port = await withService(
    () => jsonReply({}),
    async (service) => service.port,
  )
  const limits = { ...FAST_LIMITS, attempts: 2, backoffMs: REFUSED_BACKOFF_MS }
  const pending = serviceRequest(request(`http://127.0.0.1:${port}/x`, "POST"), limits)
  await Bun.sleep(LISTEN_AFTER_MS)
  const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => jsonReply({ ok: true }) })
  try {
    const reply = await within(pending, "refused then listening", PROMPT_MS)
    expect(reply.body).toEqual({ ok: true })
  } finally {
    await server.stop(true)
  }
})
