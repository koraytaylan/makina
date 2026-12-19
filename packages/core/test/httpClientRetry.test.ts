import { expect, setSystemTime, test } from "bun:test"
import { type HttpMethod, type ServiceRequest, serviceRequest } from "../src/httpClient.ts"
import { MS_PER_SECOND } from "../src/httpReply.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { withJournal } from "../src/journal.ts"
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
import { journalOfType, testJournal } from "./journalFixture.ts"
import { pollUntil, within } from "./timing.ts"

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
/** A deadline the held handler always passes, long enough for the request to reach it on a loaded machine. */
const SHORT_TIMEOUT_MS = 250
/** How long a test waits for the service to record a request its client has given up on. */
const RECORDED_POLL = { attempts: 200, intervalMs: 10 }
/** The backoff before a refused connection's first retry, doubled for each later one. */
const REFUSED_BACKOFF_MS = 100
/** The attempts of a refused request: its retries span seconds after the first refusal, so the service listens in time. */
const REFUSED_ATTEMPTS = 6
/** How long a test looks for the first refused attempt in the journal. */
const REFUSAL_POLL = { attempts: 500, intervalMs: 10 }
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

test("a Retry-After past the cap holds the same credential across paths until the stated deadline", async () => {
  const seconds = 600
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
      const retryAt = Date.parse(allowed ?? "")
      expect(error).toMatchObject({ kind: "status", status: TOO_MANY_REQUESTS, retryAt })
      const held = await rejectionOf(
        serviceRequest(request(service.url("/another")), FAST_LIMITS),
        "held",
      )
      expect(held).toMatchObject({ status: TOO_MANY_REQUESTS, retryAt })
      expect((held as Error).message).toContain("GET /another")
      expect(retryAt - before).toBeGreaterThanOrEqual(seconds * MS_PER_SECOND)
      expect(service.requests).toHaveLength(1)
      const other = await serviceRequest(
        { ...request(service.url("/x")), headers: { authorization: "Bearer other" } },
        FAST_LIMITS,
      )
      expect(other.body).toEqual({ ok: true })
      try {
        setSystemTime(retryAt - 1)
        await rejectionOf(serviceRequest(request(service.url("/x")), FAST_LIMITS), "still held")
        expect(service.requests).toHaveLength(2)
        setSystemTime(retryAt)
        const resumed = await serviceRequest(request(service.url("/x")), FAST_LIMITS)
        expect(resumed.body).toEqual({ ok: true })
      } finally {
        setSystemTime()
      }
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
      // The service records a request only after it has read it, which may follow the client's deadline.
      await pollUntil(() => service.requests.length > 0, RECORDED_POLL)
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

test("a POST on 403 with Retry-After is retried as rate-limited", async () => {
  let count = 0
  await withService(
    () => {
      count += 1
      if (count === 1) {
        return new Response(JSON.stringify({ message: "secondary rate limit" }), {
          status: FORBIDDEN,
          headers: { "content-type": "application/json", "retry-after": "0" },
        })
      }
      return jsonReply({ ok: true })
    },
    async (service) => {
      const reply = await serviceRequest(request(service.url("/x"), "POST"), FAST_LIMITS)
      expect(reply.body).toEqual({ ok: true })
      expect(service.requests).toHaveLength(2)
    },
  )
})

test("a POST whose connection was refused is retried and reaches the service once it listens", async () => {
  const port = await withService(
    () => jsonReply({}),
    async (service) => service.port,
  )
  const journal = await testJournal()
  const limits = { ...FAST_LIMITS, attempts: REFUSED_ATTEMPTS, backoffMs: REFUSED_BACKOFF_MS }
  const pending = withJournal(journal, () =>
    serviceRequest(request(`http://127.0.0.1:${port}/x`, "POST"), limits),
  )
  const attempts = () => journalOfType(journal.directory, "http")
  // The service listens only once the first attempt was refused, however late that comes.
  expect(await pollUntil(async () => (await attempts()).length > 0, REFUSAL_POLL)).toBe(true)
  const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => jsonReply({ ok: true }) })
  try {
    const reply = await within(pending, "refused then listening")
    expect(reply.body).toEqual({ ok: true })
    const [refused] = await attempts()
    expect(refused).toMatchObject({ retryable: true })
    expect(refused?.status).toBeUndefined()
  } finally {
    await server.stop(true)
  }
})
