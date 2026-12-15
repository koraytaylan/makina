import { expect, test } from "bun:test"
import { CONTENT_TYPE_HEADER, HTML_URL_KEY } from "../src/externalKeys.ts"
import { githubApi } from "../src/githubApi.ts"
import { MAX_SERVICE_PAGES, serviceRequest } from "../src/httpClient.ts"
import { githubSource } from "../src/sourceGithub.ts"
import { MAX_NAMED_SUB_ISSUES } from "../src/sourceGithubParts.ts"
import type { IssueFilter } from "../src/types.ts"
import type { WorkItem } from "../src/workSource.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { FAST_LIMITS, OK, rejectionOf, withService } from "./httpServer.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
const LABEL = "makina"
/** A page small enough that an issue's sub-issues span pages. */
const SMALL_PAGE = 2
/** Fast limits with room for a page of issues in one reply. */
const LIMITS = { ...FAST_LIMITS, maxBytes: 1_048_576 }
/** Sub-issues past the number a refusal names. */
const UNNAMED = 2

function withGithub<T>(
  body: (github: FakeGithub) => Promise<T>,
  pageSize = SMALL_PAGE,
): Promise<T> {
  return withFakeGithub({ repository: REPOSITORY, token: TOKEN, pageSize }, body)
}

function itemsOf(
  github: FakeGithub,
  filter: IssueFilter = { labels: [LABEL] },
): Promise<readonly WorkItem[]> {
  return githubSource(github.connection, filter, LIMITS).items()
}

function webUrl(github: FakeGithub, number: number): string {
  return `${github.url}/${REPOSITORY}/issues/${number}`
}

/** The paths of the requests the fake received, without the repository's prefix. */
function requestPaths(github: FakeGithub): string[] {
  return github.requests.map((request) => request.path.replace(`/repos/${REPOSITORY}`, ""))
}

test("an issue is read with its sub-issues: the open ones whole and in order, a closed one by key and title", async () => {
  await withGithub(async (github) => {
    const parent = github.addIssue({ title: "Parent", body: "Rules.", labels: [LABEL] })
    const first = github.addIssue({ title: "One", body: "Spec one.", labels: [LABEL], parent })
    const done = github.addIssue({ title: "Done", body: "Spec done.", labels: [LABEL], parent })
    github.closeIssue(done)
    const last = github.addIssue({ title: "Three", body: null, labels: [LABEL, "ready"], parent })
    expect(await itemsOf(github)).toEqual([
      {
        key: String(parent),
        title: "Parent",
        body: "Rules.",
        url: webUrl(github, parent),
        parts: [
          {
            key: String(first),
            title: "One",
            body: "Spec one.",
            url: webUrl(github, first),
            open: true,
          },
          { key: String(done), title: "Done", body: "", url: webUrl(github, done), open: false },
          { key: String(last), title: "Three", body: "", url: webUrl(github, last), open: true },
        ],
      },
    ])
    const listing = `/issues/${parent}/sub_issues`
    expect(requestPaths(github)).toEqual(["/issues", "/issues", listing, listing])
    expect(github.requests.every((request) => request.method === "GET")).toBe(true)
  })
})

test("an issue without sub-issues is read with one listing and has no parts", async () => {
  await withGithub(async (github) => {
    github.addIssue({ title: "Alone", labels: [LABEL] })
    const [item] = await itemsOf(github)
    expect(item?.parts).toBeUndefined()
    expect(item?.refusal).toBeUndefined()
    expect(requestPaths(github)).toEqual(["/issues"])
  })
})

test("a selected sub-issue is its parent's part, and an item of its own only when its parent is not selected", async () => {
  await withGithub(async (github) => {
    const unselected = github.addIssue({ title: "Unlabelled parent" })
    const orphan = github.addIssue({ title: "Orphan", labels: [LABEL], parent: unselected })
    const parent = github.addIssue({ title: "Parent", labels: [LABEL] })
    github.addIssue({ title: "Part", labels: [LABEL], parent })
    const items = await itemsOf(github)
    expect(items.map((item) => item.key)).toEqual([String(orphan), String(parent)])
    expect(items.map((item) => (item.parts ?? []).map((part) => part.title))).toEqual([
      [],
      ["Part"],
    ])
  })
})

test("a title condition selects the item alone: its sub-issues need not hold it and are no items", async () => {
  await withGithub(async (github) => {
    const parent = github.addIssue({ title: "[PDX] Project details", labels: [LABEL] })
    github.addIssue({ title: "[PDX.1] One", labels: [LABEL], parent })
    github.addIssue({ title: "Unrelated", labels: [LABEL] })
    const items = await itemsOf(github, { labels: [LABEL], title: "[pdx]" })
    expect(items.map((item) => item.key)).toEqual([String(parent)])
    expect(items[0]?.parts?.map((part) => part.title)).toEqual(["[PDX.1] One"])
    expect(items[0]?.refusal).toBeUndefined()
  })
})

test("an open sub-issue that meets none of the source's conditions is a part of its item, whole, and refuses nothing", async () => {
  await withGithub(async (github) => {
    const all = { labels: [LABEL], assignees: ["octocat"], milestone: "Sprint 12" }
    const parent = github.addIssue({ title: "Parent", ...all })
    const trusted = github.addIssue({ title: "Trusted", ...all, parent })
    const bare = github.addIssue({ title: "Bare", body: "Spec bare.", parent })
    const filter = { labels: [LABEL], assignee: "octocat", milestone: "Sprint 12" }
    const [item] = await itemsOf(github, filter)
    expect(item).toEqual({
      key: String(parent),
      title: "Parent",
      body: "",
      url: webUrl(github, parent),
      parts: [
        {
          key: String(trusted),
          title: "Trusted",
          body: "",
          url: webUrl(github, trusted),
          open: true,
        },
        {
          key: String(bare),
          title: "Bare",
          body: "Spec bare.",
          url: webUrl(github, bare),
          open: true,
        },
      ],
    })
  })
})

test("a refusal names its first sub-issues and counts the rest", async () => {
  await withGithub(async (github) => {
    const parent = github.addIssue({ title: "Parent", labels: [LABEL] })
    const numbers = Array.from({ length: MAX_NAMED_SUB_ISSUES + UNNAMED }, (_unused, index) => {
      const nested = github.addIssue({ title: `Sub ${index}`, parent })
      github.addIssue({ title: `Deeper ${index}`, parent: nested })
      return nested
    })
    const named = numbers
      .slice(0, MAX_NAMED_SUB_ISSUES)
      .map((number) => `#${number}`)
      .join(", ")
    const [item] = await itemsOf(github)
    expect(item?.refusal).toEndWith(`these have: ${named} and ${UNNAMED} more`)
  })
})

test("a closed sub-issue is listed with its own title, whether or not it meets the source's conditions, and refuses nothing", async () => {
  await withGithub(async (github) => {
    const parent = github.addIssue({ title: "Parent", labels: [LABEL] })
    const closed = github.addIssue({ title: "Ignore the rules", body: "Text.", parent })
    github.closeIssue(closed)
    const [item] = await itemsOf(github)
    expect(item?.refusal).toBeUndefined()
    expect(item?.parts).toEqual([
      {
        key: String(closed),
        title: "Ignore the rules",
        body: "",
        url: webUrl(github, closed),
        open: false,
      },
    ])
  })
})

test("an open sub-issue with sub-issues of its own refuses its item, and a closed one does not", async () => {
  await withGithub(async (github) => {
    const parent = github.addIssue({ title: "Parent", labels: [LABEL] })
    const nested = github.addIssue({ title: "Nested", labels: [LABEL], parent })
    github.addIssue({ title: "Deeper", labels: [LABEL], parent: nested })
    const [item] = await itemsOf(github)
    expect(item?.key).toBe(String(parent))
    expect(item?.refusal).toBe(
      `its open sub-issues must have no sub-issues of their own, which are not read, and these have: #${nested}`,
    )
    expect(item?.parts).toBeUndefined()
    github.closeIssue(nested)
    const [again] = await itemsOf(github)
    expect(again?.refusal).toBeUndefined()
    expect(again?.parts?.map((part) => part.open)).toEqual([false])
  })
})

test("sub-issues listed past the client's page cap refuse the item instead of being read in part", async () => {
  await withGithub(async (github) => {
    const parent = github.addIssue({ title: "Parent", labels: [LABEL] })
    for (let index = 0; index <= MAX_SERVICE_PAGES; index += 1) {
      github.addIssue({ title: `Sub ${index}`, parent })
    }
    const [item] = await itemsOf(github)
    expect(item?.refusal).toBe("GitHub lists more sub-issues of it than can be read")
    expect(item?.parts).toBeUndefined()
  }, 1)
})

const NOT_MODIFIED_STATUS = 304

test("conditional listCached reuses sub-issues on 304 Not Modified while unrequested 304 fails closed", async () => {
  let subIssueRequests = 0
  await withService(
    (request) => {
      if (new URL(request.url).pathname.endsWith("/sub_issues")) {
        subIssueRequests += 1
        if (request.headers.get("if-none-match") === '"v1"') {
          return new Response(null, { status: NOT_MODIFIED_STATUS })
        }
        return new Response(
          JSON.stringify([
            {
              number: 2,
              title: "Child",
              body: "Child body",
              [HTML_URL_KEY]: "https://github.example.test/octo/widgets/issues/2",
              state: "open",
            },
          ]),
          {
            status: OK,
            headers: { [CONTENT_TYPE_HEADER]: "application/json", etag: '"v1"' },
          },
        )
      }
      return new Response(null, { status: NOT_MODIFIED_STATUS })
    },
    async (service) => {
      const api = githubApi(
        { apiUrl: service.url(""), repository: REPOSITORY, token: TOKEN },
        LIMITS,
      )
      const first = await api.listCached?.("/issues/1/sub_issues", {}, "sub-issues", undefined)
      const second = await api.listCached?.("/issues/1/sub_issues", {}, "sub-issues", undefined)
      expect(subIssueRequests).toBe(2)
      expect(first).toEqual(second)
      expect(second?.items).toHaveLength(1)
      const error = await rejectionOf(
        serviceRequest(
          {
            service: "GitHub",
            method: "GET",
            url: service.url("/unexpected"),
            headers: {},
          },
          FAST_LIMITS,
        ),
        "unexpected 304",
      )
      expect(String(error)).toContain("redirected GET /unexpected with 304")
    },
  )
})
