import { expect, test } from "bun:test"
import { type ServiceRequest, serviceRequest } from "../src/httpClient.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import {
  BAD_REQUEST,
  CREATED,
  FAST_LIMITS,
  FORBIDDEN,
  jsonReply,
  NO_CONTENT,
  NOT_FOUND,
  OK,
  rejectionOf,
  SERVICE_UNAVAILABLE,
  UNAUTHORIZED,
  UNPROCESSABLE_CONTENT,
  withService,
} from "./httpServer.ts"

/** A service message longer than its quoted cap but within FAST_LIMITS.maxBytes. */
const LONG_MESSAGE_CHARACTERS = 600

function get(url: string, extra: Partial<ServiceRequest> = {}): ServiceRequest {
  return {
    service: "GitHub",
    method: "GET",
    url,
    headers: { accept: "application/json" },
    ...extra,
  }
}

test("a 2xx JSON reply is returned parsed, with its headers readable by lower-case name", async () => {
  await withService(
    () => jsonReply({ number: 7 }, OK, { "X-Custom": "seven" }),
    async (service) => {
      const reply = await serviceRequest(get(service.url("/repos/o/r/pulls/7")), FAST_LIMITS)
      expect(reply.status).toBe(OK)
      expect(reply.body).toEqual({ number: 7 })
      expect(reply.header("x-custom")).toBe("seven")
      expect(reply.header("x-absent")).toBeUndefined()
    },
  )
})

test("an empty 200 body and a 204 both reply with an undefined body", async () => {
  await withService(
    (request) => {
      if (new URL(request.url).pathname === "/empty") {
        return new Response("", { status: OK })
      }
      return new Response(null, { status: NO_CONTENT })
    },
    async (service) => {
      const empty = await serviceRequest(get(service.url("/empty")), FAST_LIMITS)
      const none = await serviceRequest(get(service.url("/none")), FAST_LIMITS)
      expect(empty.body).toBeUndefined()
      expect(none.status).toBe(NO_CONTENT)
      expect(none.body).toBeUndefined()
    },
  )
})

test("a body is sent as JSON with its content type, and the caller's headers are sent", async () => {
  await withService(
    () => jsonReply({ id: 1 }, CREATED),
    async (service) => {
      const request = get(service.url("/projects/1/merge_requests"), {
        method: "POST",
        body: { title: "t" },
        headers: { authorization: "Bearer test-token" },
      })
      const reply = await serviceRequest(request, FAST_LIMITS)
      const [received] = service.requests
      expect(reply.status).toBe(CREATED)
      expect(received?.method).toBe("POST")
      expect(received?.headers.get("content-type")).toBe("application/json")
      expect(received?.headers.get("authorization")).toBe("Bearer test-token")
      expect(JSON.parse(received?.body ?? "")).toEqual({ title: "t" })
    },
  )
})

test("a 404 fails with kind status, naming the service, method, path and the service's message", async () => {
  await withService(
    () => jsonReply({ message: "Not Found" }, NOT_FOUND),
    async (service) => {
      const error = await rejectionOf(
        serviceRequest(get(service.url("/repos/o/r/pulls/7?per_page=5")), FAST_LIMITS),
        "a 404",
      )
      expect(error).toBeInstanceOf(HttpRequestError)
      expect(error).toMatchObject({ kind: "status", status: NOT_FOUND, service: "GitHub" })
      expect((error as Error).message).toBe(
        "GitHub refused GET /repos/o/r/pulls/7 with 404: Not Found",
      )
      expect(service.requests).toHaveLength(1)
    },
  )
})

test("a status failure quotes the first refused field of Jira's errors when errorMessages is empty", async () => {
  await withService(
    () =>
      jsonReply(
        { errorMessages: [], errors: { resolution: "Resolution is required.", other: 7 } },
        BAD_REQUEST,
      ),
    async (service) => {
      const refused = await rejectionOf(
        serviceRequest(get(service.url("/transition")), FAST_LIMITS),
        "transition",
      )
      expect((refused as Error).message).toBe(
        "GitHub refused GET /transition with 400: Resolution is required.",
      )
    },
  )
})

test("a status failure quotes Jira's first errorMessages string, or error, or nothing", async () => {
  await withService(
    (request) => {
      const path = new URL(request.url).pathname
      if (path === "/jira") {
        return jsonReply({ errorMessages: [true, "Issue does not exist"] }, BAD_REQUEST)
      }
      if (path === "/error") {
        return jsonReply({ error: "invalid_token" }, UNAUTHORIZED)
      }
      return new Response("<html>bad</html>", { status: BAD_REQUEST })
    },
    async (service) => {
      const jira = await rejectionOf(serviceRequest(get(service.url("/jira")), FAST_LIMITS), "jira")
      const oauth = await rejectionOf(
        serviceRequest(get(service.url("/error")), FAST_LIMITS),
        "error",
      )
      const html = await rejectionOf(serviceRequest(get(service.url("/html")), FAST_LIMITS), "html")
      expect((jira as Error).message).toBe(
        "GitHub refused GET /jira with 400: Issue does not exist",
      )
      expect((oauth as Error).message).toBe("GitHub refused GET /error with 401: invalid_token")
      expect((html as Error).message).toBe("GitHub refused GET /html with 400")
    },
  )
})

test("the quoted service message is made printable and bounded", async () => {
  await withService(
    () =>
      jsonReply(
        { message: `line one\nline two ${"x".repeat(LONG_MESSAGE_CHARACTERS)}` },
        UNPROCESSABLE_CONTENT,
      ),
    async (service) => {
      const error = await rejectionOf(
        serviceRequest(get(service.url("/long")), FAST_LIMITS),
        "long",
      )
      const { message } = error as Error
      expect(message).toStartWith("GitHub refused GET /long with 422: line one line two")
      expect(message).not.toContain("\n")
      expect(message).toContain("characters omitted")
      expect(message.length).toBeLessThan(LONG_MESSAGE_CHARACTERS)
    },
  )
})

test("a request body is sent as JSON unless the request names its own media type", async () => {
  await withService(
    () => jsonReply({ ok: true }),
    async (service) => {
      const operations = [{ op: "add", path: "/fields/System.State", value: "Done" }]
      const post = get(service.url("/json"), { method: "POST", body: operations })
      await serviceRequest(post, FAST_LIMITS)
      const patch = get(service.url("/patch"), {
        method: "PATCH",
        body: operations,
        contentType: "application/json-patch+json",
      })
      await serviceRequest(patch, FAST_LIMITS)
      const [json, jsonPatch] = service.requests
      expect(json?.headers.get("content-type")).toBe("application/json")
      expect(jsonPatch?.headers.get("content-type")).toBe("application/json-patch+json")
      expect(JSON.parse(jsonPatch?.body ?? "")).toEqual(operations)
    },
  )
})

test("an HTTP-date Retry-After and GitLab ratelimit-reset headers are parsed for backoff", async () => {
  const oneSecondMs = 1000
  const expectedRequests = 3
  const pastHttpDate = new Date(Date.now() - oneSecondMs).toUTCString()
  let count = 0
  await withService(
    () => {
      count += 1
      if (count === 1) {
        return new Response(JSON.stringify({ message: "slow down" }), {
          status: SERVICE_UNAVAILABLE,
          headers: { "content-type": "application/json", "retry-after": pastHttpDate },
        })
      }
      if (count === 2) {
        return new Response(JSON.stringify({ message: "gitlab limit" }), {
          status: FORBIDDEN,
          headers: {
            "content-type": "application/json",
            "ratelimit-remaining": "0",
            "ratelimit-reset": String(Math.floor(Date.now() / oneSecondMs)),
          },
        })
      }
      return jsonReply({ ok: true })
    },
    async (service) => {
      const reply = await serviceRequest(get(service.url("/limit")), {
        ...FAST_LIMITS,
        attempts: expectedRequests,
      })
      expect(reply.body).toEqual({ ok: true })
      expect(service.requests).toHaveLength(expectedRequests)
    },
  )
})

test("an idempotent POST query is retried on timeout", async () => {
  const holdMs = 250
  const timeoutMs = 80
  let count = 0
  await withService(
    async () => {
      count += 1
      if (count === 1) {
        await Bun.sleep(holdMs)
      }
      return jsonReply({ ok: true })
    },
    async (service) => {
      const reply = await serviceRequest(
        get(service.url("/wiql"), { method: "POST", body: { query: "x" }, idempotent: true }),
        { ...FAST_LIMITS, timeoutMs, attempts: 2 },
      )
      expect(reply.body).toEqual({ ok: true })
      expect(service.requests).toHaveLength(2)
    },
  )
})
