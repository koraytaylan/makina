import { expect, test } from "bun:test"
import { AUTHOR_ASSOCIATION_KEY, SUBMITTED_AT_KEY } from "../src/externalKeys.ts"
import { githubForge } from "../src/forgeGithub.ts"
import { githubFeedback } from "../src/forgeGithubFeedback.ts"
import { githubApi } from "../src/githubApi.ts"
import { GITHUB_PAGE_SIZE } from "../src/githubListingCache.ts"
import { NOT_MODIFIED_STATUS } from "../src/httpAttempt.ts"
import { LIMITS, REPOSITORY, TOKEN } from "./forgeGithubFixture.ts"
import { jsonReply, OK, rejectionOf, withService } from "./httpServer.ts"
import { required } from "./required.ts"

const GROWN_LISTING_PAGES = 4
const AFTER = "2026-01-01T00:00:00Z"
const SUBMISSION = "2026-01-02T00:00:00Z"

function requestedReview() {
  return {
    state: "CHANGES_REQUESTED",
    id: 1,
    body: "Please revise",
    [SUBMITTED_AT_KEY]: SUBMISSION,
    [AUTHOR_ASSOCIATION_KEY]: "OWNER",
    user: { login: "ana", type: "User" },
  }
}

test("feedback finds a new page after a full last page, then transfers no unchanged listing bodies", async () => {
  const pending = Array.from({ length: GITHUB_PAGE_SIZE }, () => ({ state: "PENDING" }))
  const review = requestedReview()
  let grown = false
  let bodies = 0
  await withService(
    (request) => {
      const url = new URL(request.url)
      if (url.pathname.endsWith("/permission")) {
        return jsonReply({ permission: "admin" })
      }
      const second = url.searchParams.has("page")
      const reviews = url.pathname.endsWith("/reviews")
      let tag = `"${url.pathname}"`
      if (second) {
        tag = `"${review.state}"`
      }
      if (request.headers.get("if-none-match") === tag) {
        return new Response(null, { status: NOT_MODIFIED_STATUS })
      }
      bodies += 1
      const headers: Record<string, string> = { etag: tag }
      if (reviews && grown && !second) {
        url.searchParams.set("page", "2")
        headers.link = `<${url.href}>; rel="next"`
      }
      if (second) {
        return jsonReply([review], OK, headers)
      }
      if (reviews) {
        return jsonReply(pending, OK, headers)
      }
      return jsonReply([], OK, headers)
    },
    async (service) => {
      const forge = githubForge(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        LIMITS,
      )
      const past = { after: AFTER, own: [] }
      expect((await forge.feedback(1, past)).changesRequested).toBe(false)
      grown = true
      const changed = await forge.feedback(1, past)
      expect(changed.changesRequested).toBe(true)
      expect(changed.notes.map(({ body }) => body)).toEqual([review.body])
      const count = bodies
      const requests = service.requests.length
      expect(await forge.feedback(1, past)).toEqual(changed)
      expect(bodies - count).toBe(0)
      expect(service.requests.slice(requests)).toHaveLength(GROWN_LISTING_PAGES)
      review.state = "DISMISSED"
      expect((await forge.feedback(1, past)).changesRequested).toBe(false)
      expect(bodies - count).toBe(1)
    },
  )
})

test("a failed feedback listing aborts the other listing signals", async () => {
  const failure = new Error("reviews unavailable")
  const siblings: (AbortSignal | undefined)[] = []
  const api = {
    owner: "octo",
    send: () => Promise.resolve(),
    list: (path: string, _query: unknown, _subject: string, signal: AbortSignal | undefined) => {
      if (path.endsWith("/reviews")) {
        return Promise.reject(failure)
      }
      siblings.push(signal)
      return Promise.resolve({ items: [], truncated: false })
    },
  }
  expect(
    await rejectionOf(githubFeedback(api, 1, { after: AFTER, own: [] }, undefined), "feedback"),
  ).toBe(failure)
  expect(siblings.map((signal) => signal?.aborted)).toEqual([true, true])
})

test("listing validators are scoped to the credential, and a fresh reply without an ETag drops its validator", async () => {
  let calls = 0
  await withService(
    () => {
      calls += 1
      if (calls === 1) {
        return jsonReply(["private"], OK, { etag: '"private"' })
      }
      return jsonReply([])
    },
    async (service) => {
      const read = (token: string) => {
        const api = githubApi({ apiUrl: service.url(""), repository: REPOSITORY, token }, LIMITS)
        return required(api.listCached, "a conditional listing")(
          "/pulls/1/reviews",
          {},
          "reviews",
          undefined,
        )
      }
      expect((await read(TOKEN)).items).toEqual(["private"])
      expect((await read("other")).items).toEqual([])
      expect((await read(TOKEN)).items).toEqual([])
      expect((await read(TOKEN)).items).toEqual([])
      expect(service.requests.map(({ headers }) => headers.get("if-none-match"))).toEqual([
        null,
        null,
        '"private"',
        null,
      ])
    },
  )
})

test("a changed next link on a 304 is checked before another page is read", async () => {
  await withService(
    (request) => {
      if (request.headers.has("if-none-match")) {
        return new Response(null, {
          status: NOT_MODIFIED_STATUS,
          headers: { link: '<https://elsewhere.example.test/items>; rel="next"' },
        })
      }
      return jsonReply([], OK, { etag: '"empty"' })
    },
    async (service) => {
      const api = githubApi(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        LIMITS,
      )
      const list = required(api.listCached, "a conditional listing")
      const read = () => list("/pulls/1/reviews", {}, "reviews", undefined)
      await read()
      expect(await rejectionOf(read(), "changed next link")).toMatchObject({ kind: "insecure" })
      expect(service.requests).toHaveLength(2)
    },
  )
})
