/** The issues of the loopback GitLab of `fakeGitlab.ts`: its records, their JSON, its routes and the test's changes. */
import {
  ASSIGNEE_USERNAME_KEY,
  CREATED_AT_KEY,
  ORDER_BY_KEY,
  STATE_EVENT_KEY,
  WEB_URL_KEY,
} from "../src/externalKeys.ts"
import { isPlainRecord } from "../src/record.ts"
import type { FakeGitlabRequest } from "./fakeGitlab.ts"
import type { FakeUser } from "./fakeGitlabRecords.ts"
import { pageReply } from "./fakeGitlabRecords.ts"
import type { FakeGitlabState } from "./fakeGitlabState.ts"
import { BAD_REQUEST, CREATED, NOT_FOUND } from "./httpServer.ts"

/** One note on an issue, as the work source posts it. */
interface FakeIssueNote {
  readonly id: number
  readonly author: FakeUser
  readonly body: string
}

interface FakeGitlabIssue {
  readonly iid: number
  title: string
  description: string | null
  state: "opened" | "closed"
  labels: string[]
  /** The usernames the issue is assigned to. */
  assignees: string[]
  /** The title of the issue's milestone; null without one. */
  milestone: string | null
  readonly createdAt: string
  readonly notes: FakeIssueNote[]
}

/** An issue to add: its title, and any field that differs from the defaults. */
type FakeGitlabIssueInput = Partial<Omit<FakeGitlabIssue, "iid" | "notes">> & {
  readonly title: string
}

/** The spacing of the projects' global issue ids, so a global id never equals an iid. */
const GLOBAL_ID_STRIDE = 1000
/** An issue path: its iid and what follows. */
const ISSUE_PATH = /^\/issues\/(?<iid>\d+)(?<rest>\/notes)?$/u
/** The listing's `milestone` values GitLab reads as "no milestone" or "any milestone". */
const MILESTONE_WILDCARDS: ReadonlySet<string> = new Set(["None", "Any"])

function issueJson(issue: FakeGitlabIssue, gitlab: FakeGitlabState): Record<string, unknown> {
  let milestone: Record<string, unknown> | null = null
  if (issue.milestone !== null) {
    milestone = { title: issue.milestone, state: "active" }
  }
  return {
    id: gitlab.options.projectId * GLOBAL_ID_STRIDE + issue.iid,
    iid: issue.iid,
    title: issue.title,
    description: issue.description,
    state: issue.state,
    labels: issue.labels,
    assignees: issue.assignees.map((username, index) => ({ id: index + 1, username })),
    milestone,
    [CREATED_AT_KEY]: issue.createdAt,
    [WEB_URL_KEY]: `${gitlab.webRoot}/-/issues/${issue.iid}`,
  }
}

function listingAllows(issue: FakeGitlabIssue, query: FakeGitlabRequest["query"]): boolean {
  const labels = (query.labels ?? "").split(",").filter((label) => label !== "")
  const assignee = query[ASSIGNEE_USERNAME_KEY]?.toLowerCase()
  const { milestone, state } = query
  if (query["iids[]"] !== undefined && String(issue.iid) !== query["iids[]"]) {
    return false
  }
  return (
    (state === undefined || state === "all" || issue.state === state) &&
    labels.every((label) => issue.labels.includes(label)) &&
    (assignee === undefined || issue.assignees.some((name) => name.toLowerCase() === assignee)) &&
    (milestone === undefined || MILESTONE_WILDCARDS.has(milestone) || issue.milestone === milestone)
  )
}

function listIssues(gitlab: FakeGitlabState, request: FakeGitlabRequest, url: URL): Response {
  const ascending = request.query[ORDER_BY_KEY] === "created_at" && request.query.sort === "asc"
  const entries = [...gitlab.issues.values()]
    .filter((issue) => listingAllows(issue, request.query))
    .sort((left, right) => left.iid - right.iid)
  if (!ascending) {
    entries.reverse()
  }
  const json = entries.map((issue) => issueJson(issue, gitlab))
  return pageReply(json, url, gitlab.options.pageSize)
}

function badRequest(field: string): Response {
  return Response.json(
    { message: `400 (Bad request) "${field}" not given` },
    { status: BAD_REQUEST },
  )
}

function recordBody(request: FakeGitlabRequest): Record<string, unknown> {
  if (isPlainRecord(request.body)) {
    return request.body
  }
  return {}
}

function addIssueNote(
  gitlab: FakeGitlabState,
  issue: FakeGitlabIssue,
  request: FakeGitlabRequest,
): Response {
  const { body } = recordBody(request)
  if (typeof body !== "string") {
    return badRequest("body")
  }
  const note = { id: gitlab.nextNoteId(), author: gitlab.options.botUser, body }
  issue.notes.push(note)
  return Response.json({ ...note, system: false }, { status: CREATED })
}

/** The state each `state_event` the fake takes leaves an issue in. */
const STATE_EVENTS: ReadonlyMap<unknown, FakeGitlabIssue["state"]> = new Map([
  ["close", "closed"],
  ["reopen", "opened"],
])

function updateIssue(
  gitlab: FakeGitlabState,
  issue: FakeGitlabIssue,
  request: FakeGitlabRequest,
): Response {
  const state = STATE_EVENTS.get(recordBody(request)[STATE_EVENT_KEY])
  if (state === undefined) {
    return badRequest(STATE_EVENT_KEY)
  }
  issue.state = state
  return Response.json(issueJson(issue, gitlab))
}

/** The fake's answer to a request under `/issues`, or undefined when `path` is not one. */
function routeIssues(
  gitlab: FakeGitlabState,
  request: FakeGitlabRequest,
  url: URL,
  path: string,
): Response | undefined {
  if (path === "/issues" && request.method === "GET") {
    return listIssues(gitlab, request, url)
  }
  const match = ISSUE_PATH.exec(path)?.groups
  if (match === undefined) {
    return undefined
  }
  const issue = gitlab.issues.get(Number(match.iid))
  if (issue === undefined) {
    return Response.json({ message: "404 Issue Not Found" }, { status: NOT_FOUND })
  }
  if (match.rest === "/notes" && request.method === "POST") {
    return addIssueNote(gitlab, issue, request)
  }
  if (match.rest === undefined && request.method === "PUT") {
    return updateIssue(gitlab, issue, request)
  }
  return undefined
}

/** The changes a test makes to the issues between calls. */
function issueChanges(gitlab: FakeGitlabState) {
  const at = (iid: number): FakeGitlabIssue => {
    const found = gitlab.issues.get(iid)
    if (found === undefined) {
      throw new Error(`the fake GitLab holds no issue ${iid}`)
    }
    return found
  }
  return {
    /** Add an issue (opened, unlabelled, unassigned, without a milestone) and answer its iid. */
    addIssue: (input: FakeGitlabIssueInput): number => {
      const iid = gitlab.issues.size + 1
      gitlab.issues.set(iid, {
        iid,
        description: null,
        state: "opened",
        labels: [],
        assignees: [],
        milestone: null,
        createdAt: gitlab.noteTime(undefined),
        ...input,
        notes: [],
      })
      return iid
    },
    /** The live record of the issue `iid`. */
    issue: at,
    closeIssue: (iid: number): void => {
      at(iid).state = "closed"
    },
  }
}

export type { FakeGitlabIssue, FakeGitlabIssueInput, FakeIssueNote }
export { issueChanges, routeIssues }
