import { expect, test } from "bun:test"
import {
  MAX_SERVICE_PAGES,
  nextPageUrl,
  type ServiceReply,
  type ServiceRequest,
  secureServiceUrl,
  servicePages,
} from "../src/httpClient.ts"
import { FAST_LIMITS, jsonReply, OK, rejectionOf, withService } from "./httpServer.ts"

/** A password in a URL, which no service URL may carry. */
const FAKE_PASSWORD = "test-token"
/** The last page of the three-page listing. */
const LAST_PAGE = 3

function replyWithLink(link: string | undefined): ServiceReply {
  return {
    status: 200,
    body: undefined,
    header: (name) => {
      if (name === "link") {
        return link
      }
    },
  }
}

function get(url: string): ServiceRequest {
  return { service: "GitHub", method: "GET", url, headers: {} }
}

/** The request for the page a reply's Link header names, if any. */
function followLink(reply: ServiceReply, request: ServiceRequest): ServiceRequest | undefined {
  const url = nextPageUrl(reply)
  if (url === undefined) {
    return undefined
  }
  return { ...request, url }
}

test("nextPageUrl picks the rel=next link among several", () => {
  const link =
    '<https://api.example.test/items?page=1>; rel="prev", <https://api.example.test/items?page=3>; rel="next", <https://api.example.test/items?page=9>; rel="last"'
  expect(nextPageUrl(replyWithLink(link))).toBe("https://api.example.test/items?page=3")
})

test("nextPageUrl reads an unquoted rel and a rel naming several relation types", () => {
  const unquoted = "<https://api.example.test/a?page=2>; rel=next"
  const several = '<https://api.example.test/b?page=2>; title="x"; REL="last next"'
  expect(nextPageUrl(replyWithLink(unquoted))).toBe("https://api.example.test/a?page=2")
  expect(nextPageUrl(replyWithLink(several))).toBe("https://api.example.test/b?page=2")
})

test("nextPageUrl is undefined with no Link header or no next link", () => {
  const lastPage =
    '<https://api.example.test/items?page=1>; rel="first", <https://api.example.test/items?page=1>; rel="prev"'
  expect(nextPageUrl(replyWithLink(undefined))).toBeUndefined()
  expect(nextPageUrl(replyWithLink(lastPage))).toBeUndefined()
  expect(nextPageUrl(replyWithLink('<https://api.example.test/x>; rel="nextish"'))).toBeUndefined()
})

test("servicePages returns the pages in order and stops where no next page is named", async () => {
  await withService(
    (request, service) => {
      const page = Number(new URL(request.url).searchParams.get("page"))
      const headers: Record<string, string> = {}
      if (page < LAST_PAGE) {
        headers.link = `<${service.url(`/items?page=${page + 1}`)}>; rel="next"`
      }
      return jsonReply([page], OK, headers)
    },
    async (service) => {
      const listing = await servicePages(get(service.url("/items?page=1")), followLink, FAST_LIMITS)
      expect(listing.pages.map((page) => page.body)).toEqual(
        Array.from({ length: LAST_PAGE }, (_page, index) => [index + 1]),
      )
      expect(listing.truncated).toBe(false)
    },
  )
})

test("servicePages stops at the page cap and reports the listing truncated", async () => {
  await withService(
    (request, service) => {
      const page = Number(new URL(request.url).searchParams.get("page"))
      return jsonReply([page], OK, {
        link: `<${service.url(`/items?page=${page + 1}`)}>; rel="next"`,
      })
    },
    async (service) => {
      const listing = await servicePages(get(service.url("/items?page=1")), followLink, FAST_LIMITS)
      expect(listing.pages).toHaveLength(MAX_SERVICE_PAGES)
      expect(listing.truncated).toBe(true)
      expect(service.requests).toHaveLength(MAX_SERVICE_PAGES)
    },
  )
})

test("servicePages never loops on a next page it already read", async () => {
  await withService(
    (_request, service) => jsonReply([], OK, { link: `<${service.url("/items")}>; rel="next"` }),
    async (service) => {
      const error = await rejectionOf(
        servicePages(get(service.url("/items")), followLink, FAST_LIMITS),
        "looping listing",
      )
      expect(error).toMatchObject({ kind: "malformed" })
      expect((error as Error).message).toBe(
        "GitHub named a page of GET /items it already sent as the next one",
      )
      expect(service.requests).toHaveLength(1)
    },
  )
})

test("servicePages refuses a next page at another origin, so the credential never goes there", async () => {
  await withService(
    () => jsonReply([], OK, { link: '<https://elsewhere.example.test/items>; rel="next"' }),
    async (service) => {
      const error = await rejectionOf(
        servicePages(get(service.url("/items")), followLink, FAST_LIMITS),
        "cross-origin listing",
      )
      expect(error).toMatchObject({ kind: "insecure" })
      expect((error as Error).message).toBe(
        `refused: GitHub named a next page of GET /items at another address (https://elsewhere.example.test) than the one it was asked at (http://127.0.0.1:${service.port}); the credential is never sent there. When that address is the service's own, name it in the service's settings`,
      )
      expect(service.requests).toHaveLength(1)
    },
  )
})

test("secureServiceUrl accepts https and http to a loopback host", () => {
  const accepted = [
    "https://api.github.com",
    "http://127.0.0.1:8080/api",
    "http://localhost:3000",
    "http://[::1]:9000/v4",
  ]
  expect(accepted.map((url) => secureServiceUrl(url, "github.api_url"))).toEqual(accepted)
})

test.each([
  ["http://api.github.com", "is not https"],
  ["http://127.0.0.2/", "is not https"],
  ["ftp://127.0.0.1/", "is not https"],
  [`https://user:${FAKE_PASSWORD}@api.github.com`, "carries a user name or password"],
  ["https://user@api.github.com", "carries a user name or password"],
  ["not a url", "is not a valid URL"],
  ["/relative/path", "is not a valid URL"],
])("secureServiceUrl refuses %s", (url, reason) => {
  expect(() => secureServiceUrl(url, "gitlab.api_url")).toThrow(
    `refused: the URL gitlab.api_url names ${reason}`,
  )
})
