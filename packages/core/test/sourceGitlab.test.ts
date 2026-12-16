import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import {
  ASSIGNEE_USERNAME_KEY,
  ORDER_BY_KEY,
  PER_PAGE_KEY,
  STATE_EVENT_KEY,
  WEB_URL_KEY,
} from "../src/externalKeys.ts"
import { itemDigest } from "../src/intakeText.ts"
import { mapSequentially } from "../src/sequential.ts"
import { gitlabSource } from "../src/sourceGitlab.ts"
import type { IssueFilter } from "../src/types.ts"
import { MAX_ITEM_BODY_CHARACTERS, type WorkItem } from "../src/workSource.ts"
import { FAKE_GITLAB_LIMITS, type FakeGitlab, withFakeGitlab } from "./fakeGitlab.ts"
import { rejectionOf } from "./httpServer.ts"

const PROJECT = "group/sub/widgets"
const TOKEN = "test-token"
/** A page small enough that the issues span pages. */
const SMALL_PAGE = 2
/** Fast limits with room for a long description in one reply. */
const LIMITS = { ...FAKE_GITLAB_LIMITS, maxBytes: 1_048_576 }
const MAKINA = { labels: ["makina"] }

function withGitlab<T>(body: (gitlab: FakeGitlab) => Promise<T>): Promise<T> {
  return withFakeGitlab({ project: PROJECT, token: TOKEN, pageSize: SMALL_PAGE }, body)
}

function sourceOf(gitlab: FakeGitlab, filter: IssueFilter = MAKINA) {
  return gitlabSource(gitlab.connection, filter, LIMITS)
}

async function titles(gitlab: FakeGitlab, filter: IssueFilter): Promise<string[]> {
  return (await sourceOf(gitlab, filter).items()).map((item) => item.title)
}

function itemOf(iid: number): WorkItem {
  return { key: String(iid), title: "t", body: "", url: `https://gitlab.test/${iid}` }
}

/** The part of the query every issues listing sends. */
const FIXED_QUERY = {
  state: "opened",
  [ORDER_BY_KEY]: "created_at",
  sort: "asc",
  [PER_PAGE_KEY]: "100",
}

/** The query of the issues listing's first request. */
function firstQuery(gitlab: FakeGitlab): Readonly<Record<string, string | undefined>> | undefined {
  return gitlab.requests[0]?.query
}

test("items are the open labelled issues, oldest first, keyed by iid, across pages", async () => {
  await withGitlab(async (gitlab) => {
    const first = gitlab.addIssue({
      title: "Add a widget",
      description: "Make it blue.",
      ...MAKINA,
    })
    gitlab.addIssue({ title: "Unlabelled", labels: ["bug"] })
    gitlab.closeIssue(gitlab.addIssue({ title: "Closed", ...MAKINA }))
    gitlab.addIssue({ title: "No body", labels: ["makina", "bug"] })
    gitlab.addIssue({ title: "Third", ...MAKINA })
    const items = await sourceOf(gitlab).items()
    expect(items.map((item) => item.title)).toEqual(["Add a widget", "No body", "Third"])
    expect(items[0]).toEqual({
      key: String(first),
      title: "Add a widget",
      body: "Make it blue.",
      url: `https://gitlab.test/${PROJECT}/-/issues/${first}`,
    })
    expect(items[1]?.body).toBe("")
    expect(firstQuery(gitlab)).toEqual({ ...FIXED_QUERY, labels: "makina" })
    expect(gitlab.requests.map((request) => request.query.page)).toEqual([undefined, "2"])
  })
})

test("an assignee alone is asked for by username and selects that account's issues", async () => {
  await withGitlab(async (gitlab) => {
    gitlab.addIssue({ title: "Mine", assignees: ["Ada", "bo"] })
    gitlab.addIssue({ title: "Theirs", assignees: ["bo"] })
    expect(await titles(gitlab, { labels: [], assignee: "ada" })).toEqual(["Mine"])
    expect(firstQuery(gitlab)).toEqual({ ...FIXED_QUERY, [ASSIGNEE_USERNAME_KEY]: "ada" })
  })
})

test("a milestone alone is asked for by title and must match exactly", async () => {
  await withGitlab(async (gitlab) => {
    gitlab.addIssue({ title: "In it", milestone: "Sprint 12" })
    gitlab.addIssue({ title: "None" })
    expect(await titles(gitlab, { labels: [], milestone: "Sprint 12" })).toEqual(["In it"])
    expect(firstQuery(gitlab)).toEqual({ ...FIXED_QUERY, milestone: "Sprint 12" })
  })
})

test("a title is not asked of GitLab and selects the titles that contain the text, however short", async () => {
  await withGitlab(async (gitlab) => {
    gitlab.addIssue({ title: "Fix billing totals", ...MAKINA })
    gitlab.addIssue({ title: "Totals for billing: fix", ...MAKINA })
    gitlab.addIssue({ title: "P1: payroll", ...MAKINA })
    expect(await titles(gitlab, { ...MAKINA, title: "BILLING TOTALS" })).toEqual([
      "Fix billing totals",
    ])
    expect(await titles(gitlab, { ...MAKINA, title: "p1" })).toEqual(["P1: payroll"])
    expect(firstQuery(gitlab)).toEqual({ ...FIXED_QUERY, labels: "makina" })
  })
})

test("every condition combined must hold", async () => {
  await withGitlab(async (gitlab) => {
    const all = { labels: ["makina", "ready"], assignees: ["ada"], milestone: "Sprint 12" }
    gitlab.addIssue({ title: "billing one", ...all })
    gitlab.addIssue({ title: "billing two", ...all, labels: ["makina"] })
    gitlab.addIssue({ title: "billing three", ...all, assignees: ["bo"] })
    gitlab.addIssue({ title: "billing four", ...all, milestone: null })
    gitlab.addIssue({ title: "payroll", ...all })
    const filter = { labels: ["makina", "ready"], assignee: "ada", milestone: "Sprint 12" }
    expect(await titles(gitlab, { ...filter, title: "billing" })).toEqual(["billing one"])
  })
})

test("no line of a comment reaches GitLab as a quick action", async () => {
  await withGitlab(async (gitlab) => {
    const iid = gitlab.addIssue({ title: "Add a widget", ...MAKINA })
    await sourceOf(gitlab).comment(itemOf(iid), "Blocked:\n/close\n\t/label ~done\na/b")
    expect(gitlab.issue(iid).notes.map((note) => note.body)).toEqual([
      "Blocked:\n\\/close\n\t\\/label ~done\na/b",
    ])
  })
})

test("comment posts the text as one note, with nothing added; mark started sends nothing; mark done closes the issue", async () => {
  await withGitlab(async (gitlab) => {
    const iid = gitlab.addIssue({ title: "Add a widget", ...MAKINA })
    const source = sourceOf(gitlab)
    await source.comment(itemOf(iid), "Planning started.")
    expect(gitlab.issue(iid).notes.map((note) => note.body)).toEqual(["Planning started."])
    const sent = gitlab.requests.length
    await source.mark(itemOf(iid), "started")
    expect(gitlab.requests).toHaveLength(sent)
    await source.mark(itemOf(iid), "done")
    await source.mark(itemOf(iid), "done")
    expect(gitlab.issue(iid).state).toBe("closed")
    expect(gitlab.requests.slice(sent).map(({ method, body }) => ({ method, body }))).toEqual([
      { method: "PUT", body: { [STATE_EVENT_KEY]: "close" } },
      { method: "PUT", body: { [STATE_EVENT_KEY]: "close" } },
    ])
  })
})

test("the source is named GitLab", async () => {
  await withGitlab((gitlab) => {
    expect(sourceOf(gitlab).name).toBe("GitLab")
    return Promise.resolve()
  })
})

test("an item key that is not an issue number is refused and nothing is sent", async () => {
  await withGitlab(async (gitlab) => {
    const source = sourceOf(gitlab)
    const keys = ["", "0", "07", "1/../2", "ABC-1"]
    const failures = await Promise.all(
      keys.map(async (key) => {
        const item = { ...itemOf(1), key }
        return [
          errorMessage(await rejectionOf(source.comment(item, "x"), "comment")),
          errorMessage(await rejectionOf(source.mark(item, "done"), "mark")),
        ]
      }),
    )
    expect(failures).toEqual(
      keys.map((key) => {
        const refusal = `refused: the GitLab issue key "${key}" is not an issue number`
        return [refusal, refusal]
      }),
    )
    expect(gitlab.requests).toEqual([])
  })
})

test("a long description is bounded but an edit in the omitted middle changes its digest", async () => {
  await withGitlab(async (gitlab) => {
    const side = "y".repeat(MAX_ITEM_BODY_CHARACTERS)
    for (const middle of ["a", "b"]) {
      gitlab.addIssue({ title: "Long", description: `${side}${middle}${side}`, ...MAKINA })
    }
    const [item, changed] = await sourceOf(gitlab).items()
    expect(item?.body.length).toBeLessThanOrEqual(MAX_ITEM_BODY_CHARACTERS)
    expect(item?.body).toBe(changed?.body)
    expect(itemDigest(item)).not.toBe(itemDigest(changed))
  })
})

test("a malformed issue names the listing and what it lacks", async () => {
  const issue = {
    iid: 3,
    title: "Add a widget",
    description: null,
    labels: ["makina"],
    assignees: [],
    milestone: null,
    [WEB_URL_KEY]: "https://gitlab.test/3",
  }
  const cases: [unknown, string][] = [
    ["issue", "with something other than an issue"],
    [{ ...issue, iid: 0 }, "without an issue number (iid)"],
    [{ ...issue, description: 2 }, "with an issue description that is not text"],
    [{ ...issue, title: null }, "without an issue title"],
    [{ ...issue, [WEB_URL_KEY]: 1 }, "without an issue web address"],
    [{ ...issue, labels: [{ name: "makina" }] }, "without an issue's labels as a list of names"],
    [{ ...issue, assignees: null }, "without an issue's assignees list"],
    [{ ...issue, assignees: ["ada"] }, "with an issue assignee that is not an object"],
    [{ ...issue, assignees: [{ id: 1 }] }, "without an issue assignee's username"],
    [{ ...issue, milestone: "Sprint 12" }, "with an issue milestone that is not an object"],
    [{ ...issue, milestone: { id: 1 } }, "without an issue milestone's title"],
  ]
  const messages = await withGitlab((gitlab) =>
    mapSequentially(cases, async ([entry]) => {
      gitlab.intercept(() => Response.json([entry]))
      return errorMessage(await rejectionOf(sourceOf(gitlab).items(), "items"))
    }),
  )
  expect(messages).toEqual(
    cases.map(([, what]) => `GitLab answered the open issues the source's filter selects ${what}`),
  )
})

test("a filter that cannot be asked for is refused before any request", () => {
  const connection = { apiUrl: "https://gitlab.com/api/v4", project: PROJECT, token: TOKEN }
  expect(() => gitlabSource(connection, { labels: ["a,b"] })).toThrow(
    'refused: the GitLab issue label "a,b" must be one non-empty label without a comma',
  )
  expect(() => gitlabSource(connection, { labels: [] })).toThrow(
    "refused: a GitLab source needs a label, an assignee or a milestone to select issues by, since anyone who may open an issue chooses its title",
  )
})

test("a named issue narrows the open project listing to one iid", () =>
  withGitlab(async (gitlab) => {
    gitlab.addIssue({ title: "Other", ...MAKINA })
    const only = String(gitlab.addIssue({ title: "Selected", ...MAKINA }))
    const items = await sourceOf(gitlab).items(undefined, { only })
    expect(items.map((item) => item.key)).toEqual([only])
    expect(firstQuery(gitlab)).toMatchObject({ "iids[]": only, state: "opened", labels: "makina" })
  }))
