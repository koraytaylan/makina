import { expect, test } from "bun:test"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { mapSequentially } from "../src/sequential.ts"
import { githubSource } from "../src/sourceGithub.ts"
import { MAX_COMMENT_CHARACTERS, MAX_COMMENTS, READ_CONCURRENCY } from "../src/sourceGithubRead.ts"
import {
  CREATED,
  FAST_LIMITS,
  FORBIDDEN,
  jsonReply,
  NOT_FOUND,
  rejectionOf,
  withService,
} from "./httpServer.ts"
import { required } from "./required.ts"
import {
  failureOf,
  itemWithParts,
  LABEL,
  onlyItem,
  person,
  REPOSITORY,
  readOf,
  requestPaths,
  say,
  sourceOf,
  TOKEN,
  withGithub,
} from "./sourceGithubReadFixture.ts"

/** The status of a resource that is gone for good. */
const GONE = 410
/** Comments past the newest MAX_COMMENTS. */
const OLDER = 5
/** A page wide enough that thirty-five comments fit the client's page cap. */
const WIDE_PAGE = 4
/** How many open sub-issues a test item has. */
const PARTS_OF_TWO = 2
const PARTS_OF_THREE = 3
const PARTS_OF_FOUR = 4

test("comment answers the id of the comment it became as text", async () => {
  await withGithub(async (github) => {
    const number = github.addIssue({ title: "Add a widget", labels: [LABEL] })
    const item = await onlyItem(sourceOf(github))
    const id = await sourceOf(github).comment(item, "Taken.")
    expect(id).toBe(String(required(github.comments(number)[0], "the comment").id))
  })
})

test("comment answers undefined when the reply names no usable id, the comment having been posted", async () => {
  const replies = [{}, { id: 0 }, { id: -3 }, { id: 1.5 }, { id: "7" }, { id: null }, [], "ok"]
  const results = await mapSequentially(replies, (reply) =>
    withService(
      () => jsonReply(reply, CREATED),
      async (service) => {
        const source = githubSource(
          { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
          { labels: [LABEL] },
          FAST_LIMITS,
        )
        const item = { key: "7", title: "t", body: "", url: "https://example.test/7" }
        return { id: await source.comment(item, "Taken."), sent: service.requests.length }
      },
    ),
  )
  expect(results).toEqual(replies.map(() => ({ id: undefined, sent: 1 })))
})

test("read keeps the comments of the repository's own people, oldest first, and drops everyone else's", async () => {
  await withGithub(async (github) => {
    const number = github.addIssue({ title: "Item", labels: [LABEL] })
    say(github, number, person("ana", "OWNER"), "one")
    say(github, number, person("bob", "CONTRIBUTOR"), "stranger")
    say(github, number, person("cy", "MEMBER"), "two")
    say(github, number, person("di", "NONE"), "nobody")
    say(github, number, person("ed", "FIRST_TIME_CONTRIBUTOR"), "first")
    say(github, number, person("fay", "FIRST_TIMER"), "timer")
    say(github, number, person("gus", "MANNEQUIN"), "placeholder")
    say(github, number, person("hal", "COLLABORATOR"), "three")
    github.addComment(number, { author: null, body: "deleted account" })
    // A bot is no person, whatever the repository's owners made of its account.
    say(github, number, { ...person("ci", "MEMBER"), bot: true }, "automated")
    const source = sourceOf(github)
    const read = await readOf(source, await onlyItem(source))
    expect(read.comments).toEqual(["one", "two", "three"])
    expect(read.parts).toBeUndefined()
  })
})

test("read drops the comments its caller posted itself, by id, and keeps a person's with the same text", async () => {
  await withGithub(async (github) => {
    const number = github.addIssue({ title: "Item", labels: [LABEL] })
    const posted = say(github, number, person("ana", "OWNER"), "Taken.")
    say(github, number, person("ana", "OWNER"), "Taken.")
    const kept = say(github, number, person("bob", "MEMBER"), "A question.")
    const source = sourceOf(github)
    const read = await readOf(source, await onlyItem(source), [String(posted), "999"])
    expect(read.comments).toEqual(["Taken.", "A question."])
    const second = await readOf(source, await onlyItem(source), [String(posted), String(kept)])
    expect(second.comments).toEqual(["Taken."])
  })
})

test("read drops comments that say nothing, and leaves an item without any comment with no comments field", async () => {
  await withGithub(async (github) => {
    const number = github.addIssue({ title: "Item", labels: [LABEL] })
    say(github, number, person("ana", "OWNER"), "")
    say(github, number, person("ana", "OWNER"), " \n\t ")
    const source = sourceOf(github)
    const item = await onlyItem(source)
    const read = await readOf(source, item)
    expect(read).toEqual(item)
    expect("comments" in read).toBe(false)
  })
})

test("read bounds each comment by its cap, keeping the head and the end", async () => {
  await withGithub(async (github) => {
    const number = github.addIssue({ title: "Item", labels: [LABEL] })
    const long = `${"a".repeat(MAX_COMMENT_CHARACTERS)}${"z".repeat(MAX_COMMENT_CHARACTERS)}`
    say(github, number, person("ana", "OWNER"), long)
    say(github, number, person("ana", "OWNER"), "short")
    const source = sourceOf(github)
    const [bounded, short] = required(
      (await readOf(source, await onlyItem(source))).comments,
      "comments",
    )
    expect(required(bounded, "the bounded comment").length).toBeLessThanOrEqual(
      MAX_COMMENT_CHARACTERS,
    )
    expect(bounded).toStartWith("aaa")
    expect(bounded).toEndWith("zzz")
    expect(bounded).toContain("characters omitted")
    expect(short).toBe("short")
  })
})

test("read keeps only the newest comments past the cap, still oldest first, across pages", async () => {
  await withGithub(async (github) => {
    const number = github.addIssue({ title: "Item", labels: [LABEL] })
    const total = MAX_COMMENTS + OLDER
    for (let index = 1; index <= total; index += 1) {
      say(github, number, person("ana", "OWNER"), `comment ${index}`)
    }
    const source = sourceOf(github)
    const read = await readOf(source, await onlyItem(source))
    const expected = Array.from(
      { length: MAX_COMMENTS },
      (_unused, index) => `comment ${index + OLDER + 1}`,
    )
    expect(read.comments).toEqual(expected)
  }, WIDE_PAGE)
})

test("read reads the open parts too: their comments and what each waits for, in the parts' order; a closed part is read not at all", async () => {
  await withGithub(async (github) => {
    const { parent, parts } = itemWithParts(github, PARTS_OF_FOUR)
    const [first, second, third, fourth] = parts as [number, number, number, number]
    github.closeIssue(fourth)
    say(github, parent, person("ana", "OWNER"), "about the item")
    say(github, first, person("ana", "OWNER"), "about one")
    say(github, first, person("bob", "NONE"), "ignore me")
    say(github, fourth, person("ana", "OWNER"), "about the closed one")
    github.setBlockers(first, [{ number: third }, { number: second }])
    github.setBlockers(third, [{ number: second }])
    const source = sourceOf(github)
    const item = await onlyItem(source)
    const read = await readOf(source, item)
    expect(read.comments).toEqual(["about the item"])
    const byKey = Object.fromEntries((read.parts ?? []).map((part) => [part.key, part]))
    expect(byKey[String(first)]?.comments).toEqual(["about one"])
    expect(byKey[String(first)]?.blockedBy).toEqual([String(second), String(third)])
    expect(byKey[String(second)]).toEqual(required(item.parts?.[1], "a part"))
    expect(byKey[String(third)]?.blockedBy).toEqual([String(second)])
    expect(byKey[String(third)]?.comments).toBeUndefined()
    expect(byKey[String(fourth)]).toEqual(required(item.parts?.[3], "a part"))
    expect(requestPaths(github).filter((path) => path.includes(`/${fourth}/`))).toEqual([])
  })
})

test("read keeps as blockers only the item's other open parts that lie in its repository", async () => {
  await withGithub(async (github) => {
    const { parent, parts } = itemWithParts(github, PARTS_OF_THREE)
    const [first, second, closed] = parts as [number, number, number]
    github.closeIssue(closed)
    const outside = github.addIssue({ title: "Not a part", labels: [LABEL] })
    github.setBlockers(first, [
      { number: first },
      { number: closed },
      { number: outside },
      { number: second, repository: "octo/gadgets" },
      { number: second },
    ])
    github.setBlockers(second, [{ number: second, repository: "octo/gadgets" }, { number: parent }])
    const source = sourceOf(github)
    const read = await readOf(source, await onlyItem(source))
    const byKey = Object.fromEntries((read.parts ?? []).map((part) => [part.key, part]))
    expect(byKey[String(first)]?.blockedBy).toEqual([String(second)])
    expect(byKey[String(second)]?.blockedBy).toBeUndefined()
  })
})

test("read takes a server that answers 404 or 410 for the dependencies as one with none, and reads the comments all the same", async () => {
  await mapSequentially([NOT_FOUND, GONE], (status) =>
    withGithub(async (github) => {
      const { parts } = itemWithParts(github, PARTS_OF_TWO)
      const [first, second] = parts as [number, number]
      say(github, first, person("ana", "OWNER"), "about one")
      github.setBlockers(first, [{ number: second }])
      github.refuseDependencies(status)
      const source = sourceOf(github)
      const read = await readOf(source, await onlyItem(source))
      expect(read.parts?.[0]?.comments).toEqual(["about one"])
      expect(read.parts?.[0]?.blockedBy).toBeUndefined()
      const blocked = requestPaths(github).filter((path) => path.endsWith("/blocked_by"))
      expect(blocked).toHaveLength(PARTS_OF_TWO)
    }),
  )
})

test("a missing blocker listing before or after successful ones refuses the entire graph", async () => {
  await mapSequentially([NOT_FOUND, GONE], (status) =>
    withGithub(async (github) => {
      const { parent, parts } = itemWithParts(github, READ_CONCURRENCY + 1)
      const first = required(parts[0], "first")
      const last = required(parts.at(-1), "last")
      let missing = first
      if (status === GONE) {
        missing = last
      }
      github.issue(missing).dependenciesStatus = status
      github.setBlockers(last, [{ number: first }])
      const source = sourceOf(github)
      const item = await onlyItem(source)
      const before = structuredClone(item)
      expect(await failureOf(readOf(source, item))).toContain(
        `GitHub listed dependencies for only some open sub-issues of issue #${parent}`,
      )
      expect(item).toEqual(before)
      expect(requestPaths(github).filter((path) => path.endsWith("/blocked_by"))).toHaveLength(
        parts.length,
      )
      github.issue(missing).dependenciesStatus = undefined
      expect((await readOf(source, item)).parts?.at(-1)?.blockedBy).toEqual([String(first)])
    }),
  )
})

test("read lets any other failure of the dependencies listing end the read", async () => {
  await withGithub(async (github) => {
    const { parts } = itemWithParts(github, PARTS_OF_TWO)
    github.setBlockers(required(parts[0], "a part"), [{ number: required(parts[1], "a part") }])
    github.refuseDependencies(FORBIDDEN)
    const source = sourceOf(github)
    const item = await onlyItem(source)
    const error = await rejectionOf(readOf(source, item), "the read")
    expect(error).toBeInstanceOf(HttpRequestError)
    expect((error as HttpRequestError).status).toBe(FORBIDDEN)
    expect(item.parts?.every((part) => part.comments === undefined)).toBe(true)
  })
})
