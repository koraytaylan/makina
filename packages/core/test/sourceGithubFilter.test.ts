import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import {
  HTML_URL_KEY,
  LINK_HEADER,
  PARENT_ISSUE_URL_KEY,
  PER_PAGE_KEY,
  REPOSITORY_URL_KEY,
} from "../src/externalKeys.ts"
import { MAX_GITHUB_LISTING_ITEMS } from "../src/githubListingCache.ts"
import { MAX_SERVICE_PAGES } from "../src/httpClient.ts"
import { githubSource } from "../src/sourceGithub.ts"
import type { IssueFilter } from "../src/types.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { FAST_LIMITS, jsonReply, OK, rejectionOf, withService } from "./httpServer.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
const HEAD = "1111111111111111111111111111111111111111"
/** A page small enough that the issues span pages. */
const SMALL_PAGE = 2
/** Fast limits with room for a page of issues in one reply. */
const LIMITS = { ...FAST_LIMITS, maxBytes: 1_048_576 }
/** The issue a reply sent against the filter keeps. */
const KEPT = 1
/** The issue of that reply that lacks the label. */
const UNLABELLED = 2
/** The issue of that reply assigned to another account. */
const OTHER_ASSIGNEE = 3

function withGithub<T>(body: (github: FakeGithub) => Promise<T>): Promise<T> {
  return withFakeGithub({ repository: REPOSITORY, token: TOKEN, pageSize: SMALL_PAGE }, body)
}

async function titles(github: FakeGithub, filter: IssueFilter): Promise<string[]> {
  const items = await githubSource(github.connection, filter, LIMITS).items()
  return items.map((item) => item.title)
}

/** The part of the query every issues listing sends. */
const FIXED_QUERY = { state: "open", sort: "created", direction: "asc", [PER_PAGE_KEY]: "100" }

/** The query of the issues listing's first request. */
function firstQuery(github: FakeGithub): Readonly<Partial<Record<string, string>>> | undefined {
  return github.requests.find((request) => request.path.endsWith("/issues"))?.query
}

test("several labels are asked for comma-joined and an issue must carry every one", async () => {
  await withGithub(async (github) => {
    github.addIssue({ title: "Both", labels: ["makina", "ready"] })
    github.addIssue({ title: "One", labels: ["makina"] })
    expect(await titles(github, { labels: ["makina", "ready"] })).toEqual(["Both"])
    expect(firstQuery(github)).toEqual({ ...FIXED_QUERY, labels: "makina,ready" })
  })
})

test("an assignee alone is asked for, and selects the issues assigned to that account", async () => {
  await withGithub(async (github) => {
    github.addIssue({ title: "Mine", assignees: ["OctoCat", "ana"] })
    github.addIssue({ title: "Theirs", assignees: ["ana"] })
    github.addIssue({ title: "Nobody's" })
    expect(await titles(github, { labels: [], assignee: "octocat" })).toEqual(["Mine"])
    expect(firstQuery(github)).toEqual({ ...FIXED_QUERY, assignee: "octocat" })
  })
})

test("a milestone alone is matched on the issues returned, exactly, and a missing one matches none", async () => {
  await withGithub(async (github) => {
    github.addIssue({ title: "In it", milestone: "Sprint 12" })
    github.addIssue({ title: "Other", milestone: "Sprint 12b" })
    github.addIssue({ title: "Lowercase", milestone: "sprint 12" })
    github.addIssue({ title: "None" })
    expect(await titles(github, { labels: [], milestone: "Sprint 12" })).toEqual(["In it"])
    expect(firstQuery(github)).toEqual({ ...FIXED_QUERY, milestone: "1" })
  })
})

test("a title narrows the labelled issues to those whose title contains it, case ignored", async () => {
  await withGithub(async (github) => {
    github.addIssue({ title: "Fix BILLING totals", labels: ["makina"] })
    github.addIssue({ title: "Fix totals", labels: ["makina"] })
    github.addIssue({ title: "billing, unlabelled" })
    expect(await titles(github, { labels: ["makina"], title: "billing" })).toEqual([
      "Fix BILLING totals",
    ])
  })
})

test("every condition combined must hold, across pages, and a pull request is still skipped", async () => {
  await withGithub(async (github) => {
    const all = { labels: ["makina"], assignees: ["octocat"], milestone: "Sprint 12" }
    github.addIssue({ title: "billing one", ...all })
    github.addIssue({ title: "billing two", ...all, milestone: "Sprint 13" })
    github.addIssue({ title: "payroll", ...all })
    github.pushBranch("feature", HEAD)
    const pull = github.openPullRequest({ branch: "feature", title: "billing pull" })
    github.issue(pull).labels.push("makina")
    github.issue(pull).assignees.push("octocat")
    github.issue(pull).milestone = "Sprint 12"
    github.addIssue({ title: "billing three", ...all })
    const filter = {
      labels: ["makina"],
      assignee: "octocat",
      milestone: "Sprint 12",
      title: "billing",
    }
    expect(await titles(github, filter)).toEqual(["billing one", "billing three"])
    expect(
      github.requests
        .filter((request) => request.path.endsWith("/issues"))
        .map((request) => request.query.page),
    ).toEqual([undefined, "2"])
  })
})

/** Run `body` with one more open labelled issue than the page cap reads, the newest alone in a milestone. */
function withIssuesPastTheCap<T>(body: (github: FakeGithub) => Promise<T>): Promise<T> {
  return withFakeGithub({ repository: REPOSITORY, token: TOKEN, pageSize: 1 }, (github) => {
    for (const page of Array.from({ length: MAX_SERVICE_PAGES }, (_unused, index) => index)) {
      github.addIssue({ title: `Old ${page}`, labels: ["makina"] })
    }
    github.addIssue({ title: "billing, new", labels: ["makina"], milestone: "v2" })
    return body(github)
  })
}

test("a listing cut at the page cap resolves milestones server-side and fails closed when a title is matched only on what was returned", async () => {
  await withIssuesPastTheCap(async (github) => {
    expect(await titles(github, { labels: [], milestone: "v2" })).toEqual(["billing, new"])
    expect(await titles(github, { labels: ["makina"], milestone: "v2" })).toEqual(["billing, new"])
    const failure = errorMessage(
      await rejectionOf(
        githubSource(github.connection, { labels: ["makina"], title: "billing" }, LIMITS).items(),
        "items",
      ),
    )
    const cut = `GitHub listed more than ${MAX_SERVICE_PAGES} pages of the open issues the source's filter selects, so they cannot all be read`
    expect(failure).toBe(cut)
    expect(new Set(github.requests.map((request) => request.method))).toEqual(new Set(["GET"]))
  })
})

test("a listing cut at the page cap answers its oldest issues when GitHub was asked for every condition", async () => {
  await withIssuesPastTheCap(async (github) => {
    const oldest = Array.from({ length: MAX_SERVICE_PAGES }, (_unused, index) => `Old ${index}`)
    expect(await titles(github, { labels: ["makina"] })).toEqual(oldest)
  })
})

test("a truncated listing checks a shared parent once and agrees with named selection", async () => {
  await withIssuesPastTheCap(async (github) => {
    const first = 1
    const second = 2
    const parent = MAX_SERVICE_PAGES + 1
    github.issue(first).parent = parent
    github.issue(second).parent = parent
    github.addIssue({ title: "Another issue beyond the cap", labels: ["makina"] })
    const source = githubSource(github.connection, { labels: ["makina"] }, LIMITS)
    const listed = () => source.items(undefined, { includeParts: false })
    const named = () => source.items(undefined, { only: String(first), includeParts: false })
    const children = [String(first), String(second)]
    const parentPath = `/repos/${REPOSITORY}/issues/${parent}`
    const parentReads = () => github.requests.filter((request) => request.path === parentPath)
    const safeKeys = (await listed()).map((item) => item.key)
    expect(safeKeys).toHaveLength(MAX_SERVICE_PAGES - children.length)
    expect(safeKeys.filter((key) => children.includes(key))).toEqual([])
    expect(parentReads()).toHaveLength(1)
    expect(await named()).toEqual([])
    const readsBeforeRelabelling = parentReads().length
    github.issue(parent).labels = []
    expect(
      (await listed()).map((item) => item.key).filter((key) => children.includes(key)),
    ).toEqual(children)
    expect(parentReads()).toHaveLength(readsBeforeRelabelling + 1)
    expect((await named()).map((item) => item.key)).toEqual([String(first)])
    github.issue(parent).labels = ["makina"]
    github.closeIssue(parent)
    expect(
      (await listed()).map((item) => item.key).filter((key) => children.includes(key)),
    ).toEqual(children)
    expect((await named()).map((item) => item.key)).toEqual([String(first)])
  })
})

test("a truncated listing with too many missing parents makes no parent requests", async () => {
  const issuePath = `/repos/${REPOSITORY}/issues`
  await withService(
    (request, service) => {
      const url = new URL(request.url)
      const page = Number(url.searchParams.get("page") ?? "1")
      const repository = service.url(`/repos/${REPOSITORY}`)
      let items: unknown[] = []
      if (page === 1) {
        items = Array.from({ length: MAX_GITHUB_LISTING_ITEMS + 1 }, (_unused, index) => ({
          number: index + 1,
          title: "Child",
          body: null,
          [HTML_URL_KEY]: service.url(`/issue/${index + 1}`),
          [REPOSITORY_URL_KEY]: repository,
          [PARENT_ISSUE_URL_KEY]: `${repository}/issues/${index + MAX_GITHUB_LISTING_ITEMS + 2}`,
          labels: ["makina"],
          assignees: [],
        }))
      }
      return jsonReply(items, OK, {
        [LINK_HEADER]: `<${service.url(issuePath)}?page=${page + 1}>; rel="next"`,
      })
    },
    async (service) => {
      const source = githubSource(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        { labels: ["makina"] },
        LIMITS,
      )
      await expect(source.items(undefined, { includeParts: false })).rejects.toThrow(
        `GitHub listed more than ${MAX_GITHUB_LISTING_ITEMS} distinct missing parents`,
      )
      expect(service.requests).toHaveLength(MAX_SERVICE_PAGES)
      expect(service.requests.every(({ target }) => target.startsWith(`${issuePath}?`))).toBe(true)
    },
  )
})

test("a truncated listing fails closed when GitHub will not identify the missing parent", async () => {
  await withIssuesPastTheCap(async (github) => {
    const child = 1
    const missing = MAX_SERVICE_PAGES + 2
    github.issue(child).parent = missing
    const source = githubSource(github.connection, { labels: ["makina"] }, LIMITS)
    const failure = await rejectionOf(
      source.items(undefined, { includeParts: false }),
      "the missing parent",
    )
    expect(errorMessage(failure)).toContain(`GET /repos/${REPOSITORY}/issues/${missing} with 404`)
    expect(new Set(github.requests.map((request) => request.method))).toEqual(new Set(["GET"]))
  })
})

test("an issue a server returns against the filter is still left out", async () => {
  const issue = (number: number, labels: string[], assignee: string) => ({
    number,
    title: `Issue ${number}`,
    body: null,
    [HTML_URL_KEY]: `https://github.example.test/${number}`,
    labels: labels.map((name) => ({ name })),
    assignees: [{ login: assignee }],
    milestone: null,
  })
  const reply = [
    issue(KEPT, ["makina"], "octocat"),
    issue(UNLABELLED, [], "octocat"),
    issue(OTHER_ASSIGNEE, ["makina"], "ana"),
  ]
  const items = await withService(
    () => jsonReply(reply),
    (service) =>
      githubSource(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        { labels: ["makina"], assignee: "octocat" },
        LIMITS,
      ).items(),
  )
  expect(items.map((item) => item.key)).toEqual([String(KEPT)])
})

test("an eligible issue past the listing cap needs just its own request", () =>
  withIssuesPastTheCap(async (github) => {
    const only = String(MAX_SERVICE_PAGES + 1)
    const source = githubSource(
      github.connection,
      { labels: ["makina"], milestone: "v2", title: "billing" },
      LIMITS,
    )
    expect(
      (await source.items(undefined, { only, includeParts: false })).map((item) => item.key),
    ).toEqual([only])
    expect(github.requests.map((request) => request.path)).toEqual([
      `/repos/${REPOSITORY}/issues/${only}`,
    ])
  }))

test("a named issue must be open and eligible and its parent must not be selected", () =>
  withGithub(async (github) => {
    const filter = { labels: ["makina"] }
    const source = githubSource(github.connection, filter, LIMITS)
    const parent = github.addIssue({ title: "Parent", ...filter })
    const child = github.addIssue({ title: "Child", parent, ...filter })
    const named = (key: number) => source.items(undefined, { only: String(key) })
    expect(await named(child)).toEqual([])
    expect(github.requests.map((request) => request.path)).toEqual(
      [child, parent].map((key) => `/repos/${REPOSITORY}/issues/${key}`),
    )
    github.closeIssue(parent)
    expect((await named(child)).map((item) => item.title)).toEqual(["Child"])
    expect(await named(parent)).toEqual([])
    expect(await named(child + 1)).toEqual([])
  }))
