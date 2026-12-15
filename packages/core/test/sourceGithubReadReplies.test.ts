import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import { AUTHOR_ASSOCIATION_KEY } from "../src/externalKeys.ts"
import { MAX_SERVICE_PAGES } from "../src/httpClient.ts"
import { mapSequentially } from "../src/sequential.ts"
import { githubSource } from "../src/sourceGithub.ts"
import { READ_CONCURRENCY } from "../src/sourceGithubRead.ts"
import type { WorkItem } from "../src/workSource.ts"
import { FAST_LIMITS, jsonReply, NOT_FOUND, rejectionOf, withService } from "./httpServer.ts"
import { required } from "./required.ts"
import {
  failureOf,
  issueReply,
  itemWithParts,
  LABEL,
  LIMITS,
  onlyItem,
  person,
  REPOSITORY,
  readOf,
  say,
  sourceOf,
  TOKEN,
  withGithub,
} from "./sourceGithubReadFixture.ts"

/** Open parts past what one round of reads holds. */
const EXTRA_PARTS = 6
/** How long a loopback reply is held so the requests overlap. */
const OVERLAP_MS = 25
/** Open parts of the item the second tests read. */
const PARTS_OF_TWO = 2

test("read refuses a comments listing that stops at the page cap, and reads none of it", async () => {
  await withGithub(async (github) => {
    const number = github.addIssue({ title: "Item", labels: [LABEL] })
    for (let index = 0; index <= MAX_SERVICE_PAGES; index += 1) {
      say(github, number, person("ana", "OWNER"), `comment ${index}`)
    }
    const source = sourceOf(github)
    const item = await onlyItem(source)
    expect(await failureOf(readOf(source, item))).toBe(
      `malformed: GitHub listed more than ${MAX_SERVICE_PAGES} pages of the comments of issue ${number}, so they cannot all be read`,
    )
  }, 1)
})

test("read refuses a comment entry that lacks a field or holds it with the wrong type", async () => {
  const user = { login: "ana", type: "User" }
  const owned = { [AUTHOR_ASSOCIATION_KEY]: "OWNER", user }
  const entries: [unknown, string][] = [
    [{ id: 1, user, body: "x" }, "an author association"],
    [{ id: 1, user, [AUTHOR_ASSOCIATION_KEY]: 7, body: "x" }, "an author association"],
    [{ ...owned, body: "x" }, "a comment id"],
    [{ id: "1", ...owned, body: "x" }, "a comment id"],
    [{ id: 1, ...owned, body: 3 }, "a comment body"],
    // The author is read fail closed: an entry that does not say who wrote it is no comment.
    [{ id: 1, [AUTHOR_ASSOCIATION_KEY]: "OWNER", body: "x" }, "an author"],
    [{ id: 1, ...owned, user: { type: "User" }, body: "x" }, "an author login"],
    [{ id: 1, ...owned, user: { login: "ana" }, body: "x" }, "an author type"],
    ["not a record", "a comment"],
  ]
  const item: WorkItem = { key: "1", title: "t", body: "", url: "https://example.test/1" }
  const fine = { id: 9, ...owned, body: "fine" }
  const failures = await mapSequentially(entries, ([entry]) =>
    withService(
      () => jsonReply([fine, entry]),
      (service) => {
        const connection = { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN }
        const source = githubSource(connection, { labels: [LABEL] }, FAST_LIMITS)
        return failureOf(readOf(source, item))
      },
    ),
  )
  expect(failures).toEqual(
    entries.map(([, what]) => `malformed: GitHub answered the comments of issue 1 without ${what}`),
  )
})

test("read returns an item with a refusal unchanged and sends nothing", async () => {
  await withGithub(async (github) => {
    const item: WorkItem = {
      key: "5",
      title: "t",
      body: "b",
      url: "https://example.test/5",
      refusal: "a sub-issue is not trusted",
      parts: [{ key: "6", title: "p", body: "", url: "https://example.test/6", open: true }],
    }
    const read = await readOf(sourceOf(github), item)
    expect(read).toBe(item)
    expect(github.requests).toEqual([])
  })
})

test("read changes nothing in the item it is given", async () => {
  await withGithub(async (github) => {
    const { parent, parts } = itemWithParts(github, PARTS_OF_TWO)
    say(github, parent, person("ana", "OWNER"), "about the item")
    say(github, required(parts[0], "a part"), person("ana", "OWNER"), "about one")
    github.setBlockers(required(parts[0], "a part"), [{ number: required(parts[1], "a part") }])
    const source = sourceOf(github)
    const item = await onlyItem(source)
    const before = structuredClone(item)
    const read = await readOf(source, item)
    expect(item).toEqual(before)
    expect(read).not.toBe(item)
    expect(read.parts).not.toBe(item.parts)
    expect(read).toEqual({
      ...before,
      comments: ["about the item"],
      parts: [
        {
          ...required(before.parts?.[0], "a part"),
          comments: ["about one"],
          blockedBy: [String(parts[1])],
        },
        required(before.parts?.[1], "a part"),
      ],
    })
  })
})

test("read refuses an item key that is not an issue number and sends nothing", async () => {
  await withGithub(async (github) => {
    const item: WorkItem = { key: "ABC-1", title: "t", body: "", url: "https://example.test/1" }
    const error = await rejectionOf(readOf(sourceOf(github), item), "the read")
    expect(errorMessage(error)).toBe('refused: the GitHub issue key "ABC-1" is not an issue number')
    expect(github.requests).toEqual([])
  })
})

test("read keeps no more than its bound of requests in flight", async () => {
  const parentNumber = 3
  const openParts = READ_CONCURRENCY + EXTRA_PARTS
  const keys = Array.from({ length: openParts }, (_unused, index) =>
    String(parentNumber + 1 + index),
  )
  let active = 0
  let widest = 0
  const item: WorkItem = {
    key: String(parentNumber),
    title: "Parent",
    body: "",
    url: "https://example.test/3",
    parts: keys.map((key) => ({
      key,
      title: key,
      body: "",
      url: `https://example.test/${key}`,
      open: true,
    })),
  }
  await withService(
    async (request) => {
      const { pathname } = new URL(request.url)
      if (pathname.endsWith(`/issues/${parentNumber}`)) {
        return jsonReply(issueReply(parentNumber))
      }
      active += 1
      widest = Math.max(widest, active)
      await Bun.sleep(OVERLAP_MS)
      active -= 1
      return jsonReply([])
    },
    async (service) => {
      const source = githubSource(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        { labels: [LABEL] },
        FAST_LIMITS,
      )
      await readOf(source, item)
    },
  )
  expect(widest).toBeGreaterThan(1)
  expect(widest).toBeLessThanOrEqual(READ_CONCURRENCY)
})

test("read stops when its signal aborts, in flight or before it starts", async () => {
  await withGithub(async (github) => {
    itemWithParts(github, PARTS_OF_TWO)
    const source = sourceOf(github)
    const item = await onlyItem(source)
    const before = github.requests.length
    await rejectionOf(readOf(source, item, [], AbortSignal.abort()), "the aborted read")
    expect(github.requests).toHaveLength(before)
  })
  const controller = new AbortController()
  const item: WorkItem = { key: "3", title: "t", body: "", url: "https://example.test/3" }
  await withService(
    (_request, service) => {
      controller.abort()
      return service.held().then(() => jsonReply([]))
    },
    async (service) => {
      const source = githubSource(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        { labels: [LABEL] },
        LIMITS,
      )
      await rejectionOf(readOf(source, item, [], controller.signal), "the read in flight")
    },
  )
})

test("dependencies 404/410 is cached across open sub-issues on the same source instance", async () => {
  await withGithub(async (github) => {
    github.refuseDependencies(NOT_FOUND)
    itemWithParts(github, PARTS_OF_TWO)
    const source = sourceOf(github)
    const item = await onlyItem(source)
    await readOf(source, item)
    const afterFirstRead = github.requests.length
    await readOf(source, item)
    const secondReadBlockedBy = github.requests
      .slice(afterFirstRead)
      .filter((request) => request.path.endsWith("/dependencies/blocked_by"))
    expect(secondReadBlockedBy).toEqual([])
  })
})
