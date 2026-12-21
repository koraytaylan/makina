import { expect, setSystemTime, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import {
  PARENT_ISSUE_URL_KEY,
  PER_PAGE_KEY,
  PULL_REQUEST_KEY,
  STATE_REASON_KEY,
  SUB_ISSUES_SUMMARY_KEY,
} from "../src/externalKeys.ts"
import { MAX_SERVICE_PAGES } from "../src/httpClient.ts"
import { githubSource, MILESTONE_CACHE_TTL_MS } from "../src/sourceGithub.ts"
import { MAX_ITEM_BODY_CHARACTERS, type WorkItem } from "../src/workSource.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { FAST_LIMITS, jsonReply, NOT_FOUND, rejectionOf, withService } from "./httpServer.ts"
import { required } from "./required.ts"
import { issueReply, LABEL, REPOSITORY, TOKEN } from "./sourceGithubReadFixture.ts"

const HEAD = "1111111111111111111111111111111111111111"
/** A page small enough that the issues span pages. */
const SMALL_PAGE = 2
/** Fast limits with room for a long issue body in one reply. */
const LIMITS = { ...FAST_LIMITS, maxBytes: 1_048_576 }

function withGithub<T>(body: (github: FakeGithub) => Promise<T>): Promise<T> {
  return withFakeGithub({ repository: REPOSITORY, token: TOKEN, pageSize: SMALL_PAGE }, body)
}

function sourceOf(github: FakeGithub) {
  return githubSource(github.connection, { labels: [LABEL] }, LIMITS)
}

function itemOf(github: FakeGithub, number: number): WorkItem {
  return { key: String(number), title: "t", body: "", url: `${github.url}/${number}` }
}

test("items are the open labelled issues, oldest first, without pull requests", async () => {
  await withGithub(async (github) => {
    const first = github.addIssue({ title: "Add a widget", body: "Make it blue.", labels: [LABEL] })
    github.addIssue({ title: "Unlabelled", labels: ["bug"] })
    const closed = github.addIssue({ title: "Closed", labels: [LABEL] })
    github.closeIssue(closed)
    github.pushBranch("feature", HEAD)
    github.openPullRequest({ branch: "feature" })
    github.issue(github.openPullRequest({ branch: "feature" })).labels.push(LABEL)
    const second = github.addIssue({ title: "No body", body: null, labels: [LABEL, "bug"] })
    const items = await sourceOf(github).items()
    expect(items).toEqual([
      {
        key: String(first),
        title: "Add a widget",
        body: "Make it blue.",
        url: `${github.url}/${REPOSITORY}/issues/${first}`,
      },
      {
        key: String(second),
        title: "No body",
        body: "",
        url: `${github.url}/${REPOSITORY}/issues/${second}`,
      },
    ])
    expect(github.requests[0]?.query).toEqual({
      state: "open",
      labels: LABEL,
      sort: "created",
      direction: "asc",
      [PER_PAGE_KEY]: "100",
    })
  })
})

test("an item's body is cut to its cap", async () => {
  await withGithub(async (github) => {
    github.addIssue({
      title: "Long",
      body: "y".repeat(MAX_ITEM_BODY_CHARACTERS * SMALL_PAGE),
      labels: [LABEL],
    })
    const [item] = await sourceOf(github).items()
    expect(item?.body.length).toBeLessThanOrEqual(MAX_ITEM_BODY_CHARACTERS)
    expect(item?.body).toContain("characters omitted")
  })
})

test("comment posts the text on the issue as one comment, with nothing added", async () => {
  await withGithub(async (github) => {
    const number = github.addIssue({ title: "Add a widget", labels: [LABEL] })
    await sourceOf(github).comment(itemOf(github, number), "Planning started.")
    expect(github.comments(number).map((comment) => comment.body)).toEqual(["Planning started."])
  })
})

test("mark started sends nothing; mark done closes the issue as completed, and again without failing", async () => {
  await withGithub(async (github) => {
    const number = github.addIssue({ title: "Add a widget", labels: [LABEL] })
    const source = sourceOf(github)
    await source.mark(itemOf(github, number), "started")
    expect(github.requests).toEqual([])
    await source.mark(itemOf(github, number), "done")
    await source.mark(itemOf(github, number), "done")
    expect(github.issue(number).state).toBe("closed")
    expect(github.issue(number).stateReason).toBe("completed")
    expect(github.requests.map(({ method, path, body }) => ({ method, path, body }))).toEqual(
      Array.from({ length: SMALL_PAGE }, () => ({
        method: "PATCH",
        path: `/repos/${REPOSITORY}/issues/${number}`,
        body: { state: "closed", [STATE_REASON_KEY]: "completed" },
      })),
    )
  })
})

test("the source is named GitHub", async () => {
  await withGithub((github) => {
    expect(sourceOf(github).name).toBe("GitHub")
    return Promise.resolve()
  })
})

test("an item key that is not an issue number is refused and nothing is sent", async () => {
  await withGithub(async (github) => {
    const source = sourceOf(github)
    const keys = ["", "0", "07", "1/../2", "12?x=1", "ABC-1"]
    const items = keys.map((key) => ({ ...itemOf(github, 1), key }))
    const failures = await Promise.all(
      items.map(async (item) => [
        errorMessage(await rejectionOf(source.comment(item, "x"), "comment")),
        errorMessage(await rejectionOf(source.mark(item, "done"), "mark")),
      ]),
    )
    expect(failures).toEqual(
      keys.map((key) => {
        const refusal = `refused: the GitHub issue key "${key}" is not an issue number`
        return [refusal, refusal]
      }),
    )
    expect(github.requests).toEqual([])
  })
})

test("a filter that cannot be asked for is refused and nothing is sent", () => {
  const connection = { apiUrl: "https://api.github.com", repository: REPOSITORY, token: TOKEN }
  expect(() => githubSource(connection, { labels: [LABEL, " "] })).toThrow(
    'refused: the GitHub issue label " " must be one non-empty label without a comma',
  )
  expect(() => githubSource(connection, { labels: ["a,b"] })).toThrow(
    'refused: the GitHub issue label "a,b" must be one non-empty label without a comma',
  )
  expect(() => githubSource(connection, { labels: [], title: "billing" })).toThrow(
    "refused: a GitHub source needs a label, an assignee or a milestone to select issues by, since anyone who may open an issue chooses its title",
  )
})

test("withParts and hydrated items share the listed-issue cache so read skips redundant issue GETs, and milestones reuse cache across sources", async () => {
  await withGithub(async (github) => {
    const number = github.addIssue({
      title: "Cached item",
      labels: [LABEL],
      milestone: "Sprint 1",
    })
    const firstSource = githubSource(
      github.connection,
      { labels: [LABEL], milestone: "Sprint 1" },
      LIMITS,
    )
    const items = await firstSource.items()
    expect(items).toHaveLength(1)
    const afterList = github.requests.length
    const [firstItem] = items
    if (firstItem === undefined) {
      throw new Error("expected an item")
    }
    await firstSource.read?.(firstItem, [])
    expect(github.requests.slice(afterList).some((r) => r.path.endsWith(`/issues/${number}`))).toBe(
      false,
    )
    const shallow = await firstSource.items(undefined, { includeParts: false })
    const [shallowItem] = shallow
    if (shallowItem === undefined || firstSource.withParts === undefined) {
      throw new Error("expected shallow item and withParts")
    }
    const hydrated = required(await firstSource.withParts(shallowItem), "a hydrated issue")
    const beforeHydratedRead = github.requests.length
    await firstSource.read?.(hydrated, [])
    expect(
      github.requests.slice(beforeHydratedRead).some((r) => r.path.endsWith(`/issues/${number}`)),
    ).toBe(false)
    const secondSource = githubSource(
      github.connection,
      { labels: [LABEL], milestone: "Sprint 1" },
      LIMITS,
    )
    await secondSource.items()
    expect(github.requests.filter((r) => r.path.endsWith("/milestones"))).toHaveLength(1)
  })
})

test("a renamed milestone cannot hide work when the new number falls beyond the refresh page cap", async () => {
  await withGithub(async (github) => {
    const milestone = "Release"
    const labels = [LABEL]
    const old = github.addIssue({ title: "Old", labels, milestone })
    const source = githubSource(github.connection, { labels, milestone }, LIMITS)
    expect((await source.items()).map((item) => item.title)).toEqual(["Old"])
    github.issue(old).milestone = "Previous"
    for (let i = 0; i < SMALL_PAGE * MAX_SERVICE_PAGES; i += 1) {
      github.addIssue({ title: "Other", milestone: `Other ${i}` })
    }
    github.addIssue({ title: "New", labels, milestone })
    setSystemTime(Date.now() + MILESTONE_CACHE_TTL_MS)
    try {
      expect((await source.items()).map((item) => item.title)).toEqual(["New"])
      const broad = githubSource(github.connection, { labels: [], milestone }, LIMITS)
      await expect(broad.items()).rejects.toThrow(
        `GitHub listed more than ${MAX_SERVICE_PAGES} pages`,
      )
      expect(new Set(github.requests.map((request) => request.method))).toEqual(new Set(["GET"]))
    } finally {
      setSystemTime()
    }
  })
})

const PARENT = 3
const CHILD = 4
const OTHER = 5
const PARENT_PATH = `/repos/${REPOSITORY}/issues/${PARENT}`
const SUB_ISSUES_PATH = `${PARENT_PATH}/sub_issues`
const OTHER_ISSUE = { ...issueReply(OTHER), labels: [LABEL] }
const SELECTED = { ...issueReply(PARENT), labels: [LABEL], [SUB_ISSUES_SUMMARY_KEY]: { total: 2 } }

test.each([
  { change: "closed", fields: { state: "closed" } },
  { change: "lost its label", fields: { labels: [] } },
  { change: "is a pull request", fields: { [PULL_REQUEST_KEY]: {} } },
  { change: "disappeared", fields: null },
  {
    change: "has a selected parent",
    fields: { [PARENT_ISSUE_URL_KEY]: issueReply(OTHER).url },
  },
])("a refresh skips an issue that $change before reading its parts again", async ({ fields }) => {
  await withService(
    (request) => {
      const { pathname } = new URL(request.url)
      if (pathname === SUB_ISSUES_PATH) {
        return jsonReply([issueReply(CHILD)])
      }
      if (pathname === PARENT_PATH) {
        if (fields === null) {
          return jsonReply({}, NOT_FOUND)
        }
        return jsonReply({ ...SELECTED, [SUB_ISSUES_SUMMARY_KEY]: { total: 1 }, ...fields })
      }
      if (pathname.endsWith(`/issues/${OTHER}`)) {
        return jsonReply(OTHER_ISSUE)
      }
      return jsonReply([SELECTED, OTHER_ISSUE])
    },
    async (service) => {
      const source = githubSource(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        { labels: [LABEL] },
        FAST_LIMITS,
      )
      expect((await source.items()).map(({ key }) => key)).toEqual([String(OTHER)])
      const [item] = await source.items(undefined, { includeParts: false })
      const hydrate = required(source.withParts, "GitHub hydration")
      const listed = required(item, "selected issue")
      expect(await hydrate(listed)).toBeUndefined()
      expect(await hydrate({ ...listed })).toBeUndefined()
      expect(
        service.requests.filter(({ target }) => target.startsWith(SUB_ISSUES_PATH)),
      ).toHaveLength(2)
      expect(service.requests.every(({ method }) => method === "GET")).toBe(true)
    },
  )
})
