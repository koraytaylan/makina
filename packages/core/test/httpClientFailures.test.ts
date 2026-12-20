import { expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { type ServiceRequest, serviceRequest } from "../src/httpClient.ts"
import {
  FAST_LIMITS,
  jsonReply,
  MOVED_PERMANENTLY,
  rejectionOf,
  SERVICE_UNAVAILABLE,
  TOO_MANY_REQUESTS,
  withService,
} from "./httpServer.ts"
import { pollUntil, within } from "./timing.ts"
import { withUntrustedService } from "./untrustedTls.ts"

/** Bytes past FAST_LIMITS.maxBytes, for an oversized reply. */
const OVERSIZED_BYTES = 4096
/** A body that is not UTF-8: bytes that never occur in it. */
const INVALID_UTF8 = Buffer.from("fffefd", "hex")
/** A deadline the held handler always passes, long enough for the request to reach it on a loaded machine. */
const SHORT_TIMEOUT_MS = 250
/** How long a test waits for the service to record a request its client has given up on. */
const RECORDED_POLL = { attempts: 200, intervalMs: 10 }
/** Room for a TLS handshake on a loaded machine. */
const TLS_TIMEOUT_MS = 4000
/** A backoff longer than any test waits, so a retry would show as a timeout. */
const UNWAITED_BACKOFF_MS = 60_000
/** One chunk of a streamed reply. */
const CHUNK_BYTES = 256
/** Chunks in a streamed reply whose total passes FAST_LIMITS.maxBytes. */
const OVERSIZED_CHUNKS = 64

function get(url: string, extra: Partial<ServiceRequest> = {}): ServiceRequest {
  return {
    service: "GitHub",
    method: "GET",
    url,
    headers: { accept: "application/json" },
    ...extra,
  }
}

test("a redirect is never followed: it fails with kind redirect and the target is never asked", async () => {
  await withService(
    (request, service) => {
      if (new URL(request.url).pathname === "/target") {
        return jsonReply({ reached: true })
      }
      return new Response(null, {
        status: MOVED_PERMANENTLY,
        headers: { location: service.url("/target") },
      })
    },
    async (service) => {
      const error = await rejectionOf(
        serviceRequest(get(service.url("/moved")), FAST_LIMITS),
        "301",
      )
      expect(error).toMatchObject({ kind: "redirect", status: MOVED_PERMANENTLY })
      expect((error as Error).message).toStartWith("GitHub redirected GET /moved with 301")
      expect(service.requests.map((request) => request.target)).toEqual(["/moved"])
    },
  )
})

test("a reply whose Content-Length passes the byte cap fails with kind oversize", async () => {
  await withService(
    () => Response.json("x".repeat(OVERSIZED_BYTES)),
    async (service) => {
      const error = await rejectionOf(serviceRequest(get(service.url("/big")), FAST_LIMITS), "big")
      expect(error).toMatchObject({ kind: "oversize", status: undefined })
      expect((error as Error).message).toBe(
        `GitHub sent a reply to GET /big larger than ${FAST_LIMITS.maxBytes} bytes`,
      )
    },
  )
})

test("a streamed reply with no Content-Length is cut off once it passes the byte cap", async () => {
  let pulled = 0
  const chunk = new TextEncoder().encode("x".repeat(CHUNK_BYTES))
  await withService(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => {
            pulled += 1
            controller.enqueue(chunk)
            if (pulled >= OVERSIZED_CHUNKS) {
              controller.close()
            }
          },
        }),
      ),
    async (service) => {
      const error = await rejectionOf(
        serviceRequest(get(service.url("/stream")), FAST_LIMITS),
        "stream",
      )
      expect(error).toMatchObject({ kind: "oversize" })
      expect(service.requests).toHaveLength(1)
    },
  )
})

test("a 2xx body that is not JSON, or not UTF-8, fails with kind malformed", async () => {
  await withService(
    (request) => {
      if (new URL(request.url).pathname === "/binary") {
        return new Response(INVALID_UTF8)
      }
      return new Response("<html>ok</html>")
    },
    async (service) => {
      const html = await rejectionOf(serviceRequest(get(service.url("/html")), FAST_LIMITS), "html")
      const binary = await rejectionOf(
        serviceRequest(get(service.url("/binary")), FAST_LIMITS),
        "bin",
      )
      expect(html).toMatchObject({ kind: "malformed" })
      expect((html as Error).message).toBe("GitHub answered GET /html with a body that is not JSON")
      expect(binary).toMatchObject({ kind: "malformed" })
    },
  )
})

test("an attempt past its deadline fails with kind timeout after the attempts cap", async () => {
  await withService(
    async (_request, service) => {
      await service.held()
      return jsonReply({})
    },
    async (service) => {
      const limits = { ...FAST_LIMITS, timeoutMs: SHORT_TIMEOUT_MS, attempts: 2 }
      const error = await rejectionOf(serviceRequest(get(service.url("/slow")), limits), "slow")
      expect(error).toMatchObject({ kind: "timeout" })
      expect((error as Error).message).toBe("GitHub did not answer GET /slow within 0.25 s")
      // The service records a request only after it has read it, which may follow the client's last deadline.
      await pollUntil(() => service.requests.length >= 2, RECORDED_POLL)
      expect(service.requests).toHaveLength(2)
    },
  )
})

test("a connection that is refused fails with kind network and says so", async () => {
  const port = await withService(
    () => jsonReply({}),
    async (service) => service.port,
  )
  const limits = { ...FAST_LIMITS, attempts: 2 }
  const error = await rejectionOf(
    serviceRequest(get(`http://127.0.0.1:${port}/gone`), limits),
    "refused",
  )
  expect(error).toMatchObject({ kind: "network" })
  expect((error as Error).message).toBe(
    "GitHub did not answer GET /gone: the connection was refused",
  )
})

test("a certificate no trusted authority signed fails once, naming what the host needs", async () => {
  await withUntrustedService(async (url, served) => {
    // A retry would wait out this backoff, so the bound on the whole request proves there is none.
    const limits = { ...FAST_LIMITS, timeoutMs: TLS_TIMEOUT_MS, backoffMs: UNWAITED_BACKOFF_MS }
    const error = await within(
      rejectionOf(serviceRequest(get(url("/rest/api/2/search")), limits), "untrusted"),
      "the certificate failure",
    )
    expect(error).toMatchObject({ kind: "certificate", status: undefined })
    expect((error as Error).message).toBe(
      "GitHub did not answer GET /rest/api/2/search: its certificate is signed by no authority the host trusts (DEPTH_ZERO_SELF_SIGNED_CERT). By default the host trusts the authorities it ships with, not the operating system's: for a server with a certificate authority of its own, set NODE_EXTRA_CA_CERTS to that authority's certificate file in the shell that starts the host",
    )
    expect(served()).toBe(0)
  })
})

test("an insecure URL fails with kind insecure before anything is sent", async () => {
  await withService(
    () => jsonReply({}),
    async (service) => {
      const url = service.url("/x").replace("127.0.0.1", "user:pass@127.0.0.1")
      const error = await rejectionOf(serviceRequest(get(url), FAST_LIMITS), "insecure")
      expect(error).toMatchObject({ kind: "insecure" })
      expect((error as Error).message).toBe(
        "refused: the GitHub request GET was not sent: its URL carries a user name or password",
      )
      expect(service.requests).toHaveLength(0)
    },
  )
})

test("a caller's abort before the request rejects with the signal's reason and sends nothing", async () => {
  await withService(
    () => jsonReply({}),
    async (service) => {
      const controller = new AbortController()
      const reason = new Error("caller stopped")
      controller.abort(reason)
      const error = await rejectionOf(
        serviceRequest(get(service.url("/x"), { signal: controller.signal }), FAST_LIMITS),
        "aborted",
      )
      expect(error).toBe(reason)
      expect(service.requests).toHaveLength(0)
    },
  )
})

test("a caller's abort during an attempt rejects with its reason and is not retried", async () => {
  const controller = new AbortController()
  const reason = new Error("caller stopped")
  await withService(
    async (_request, service) => {
      controller.abort(reason)
      await service.held()
      return jsonReply({})
    },
    async (service) => {
      const error = await rejectionOf(
        serviceRequest(get(service.url("/x"), { signal: controller.signal }), FAST_LIMITS),
        "aborted",
      )
      expect(error).toBe(reason)
      expect(service.requests).toHaveLength(1)
    },
  )
})

test("a cooldown imposed between attempts retains the status of the request that was sent", async () => {
  await withService(
    async (request, service) => {
      if (new URL(request.url).pathname === "/limited") {
        return jsonReply({}, TOO_MANY_REQUESTS, { "retry-after": "300" })
      }
      await rejectionOf(serviceRequest(get(service.url("/limited")), FAST_LIMITS), "rate limit")
      return jsonReply({}, SERVICE_UNAVAILABLE)
    },
    async (service) => {
      const error = await rejectionOf(
        serviceRequest(get(service.url("/comment"), { method: "POST" }), FAST_LIMITS),
        "held retry",
      )
      expect(error).toMatchObject({
        kind: "status",
        status: SERVICE_UNAVAILABLE,
        retryAt: expect.any(Number),
      })
      expect(service.requests.map(({ target }) => target)).toEqual(["/comment", "/limited"])
    },
  )
})
