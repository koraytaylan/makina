/** The REST API v4 endpoints the loopback GitLab of `fakeGitlab.ts` serves, over its in-memory state. */
import { SOURCE_BRANCH_KEY, TARGET_BRANCH_KEY } from "../src/externalKeys.ts"
import { isPlainRecord } from "../src/record.ts"
import type { FakeGitlabRequest } from "./fakeGitlab.ts"
import { routeIssues } from "./fakeGitlabIssues.ts"
import {
  discussionJson,
  memberJson,
  mergeRequestJson,
  noteJson,
  pageReply,
} from "./fakeGitlabRecords.ts"
import {
  addMergeRequest,
  addNote,
  type FakeGitlabState,
  mergeRequestOf,
  openDiscussion,
} from "./fakeGitlabState.ts"
import { BAD_REQUEST, CREATED, NOT_FOUND } from "./httpServer.ts"

/** GitLab's answer to a merge request whose source branch already has an open one. */
const CONFLICT = 409

/** The path under the API root of one project's resources, its full path URL-encoded. */
const API_ROOT = "/api/v4/projects/"
/** A merge request path: its iid and what follows. */
const REQUEST_PATH = /^\/merge_requests\/(?<iid>\d+)(?<rest>\/discussions|\/notes)?$/u
/** A member lookup path, inherited members included. */
const MEMBER_PATH = /^\/members\/all\/(?<userId>\d+)$/u

function notFound(what: string): Response {
  return Response.json({ message: `404 ${what} Not Found` }, { status: NOT_FOUND })
}

function recordBody(request: FakeGitlabRequest): Record<string, unknown> {
  if (isPlainRecord(request.body)) {
    return request.body
  }
  return {}
}

function openFor(gitlab: FakeGitlabState, branch: string | undefined): readonly number[] {
  return [...gitlab.mergeRequests.values()]
    .filter((request) => request.state === "opened" && request.sourceBranch === branch)
    .map((request) => request.iid)
}

function listRequests(gitlab: FakeGitlabState, request: FakeGitlabRequest, url: URL): Response {
  const { state } = request.query
  const branch = request.query[SOURCE_BRANCH_KEY]
  const entries = [...gitlab.mergeRequests.values()]
    .filter((entry) => state === undefined || state === "all" || entry.state === state)
    .filter((entry) => branch === undefined || entry.sourceBranch === branch)
    .sort((left, right) => right.iid - left.iid)
    .map((entry) => mergeRequestJson(entry, gitlab.options.projectId, gitlab.webRoot))
  return pageReply(entries, url, gitlab.options.pageSize)
}

function createRequest(gitlab: FakeGitlabState, request: FakeGitlabRequest): Response {
  const body = recordBody(request)
  const branch = body[SOURCE_BRANCH_KEY]
  const target = body[TARGET_BRANCH_KEY]
  if (typeof branch !== "string" || typeof target !== "string" || typeof body.title !== "string") {
    return Response.json(
      { message: '400 (Bad request) "title" not given' },
      { status: BAD_REQUEST },
    )
  }
  const open = openFor(gitlab, branch)
  if (open.length > 0) {
    const message = [
      `Another open merge request already exists for this source branch: !${open[0]}`,
    ]
    return Response.json({ message }, { status: CONFLICT })
  }
  const iid = addMergeRequest(gitlab, {
    sourceBranch: branch,
    targetBranch: target,
    title: body.title,
    description: String(body.description ?? ""),
  })
  const json = mergeRequestJson(
    mergeRequestOf(gitlab, iid),
    gitlab.options.projectId,
    gitlab.webRoot,
  )
  return Response.json(json, { status: CREATED })
}

function addHostNote(gitlab: FakeGitlabState, iid: number, request: FakeGitlabRequest): Response {
  const body = recordBody(request)
  if (typeof body.body !== "string") {
    return Response.json({ message: '400 (Bad request) "body" not given' }, { status: BAD_REQUEST })
  }
  const note = { author: gitlab.options.botUser, body: body.body }
  const added = addNote(gitlab, openDiscussion(gitlab, iid), note, {
    system: false,
    resolvable: false,
  })
  return Response.json(noteJson(added), { status: CREATED })
}

function routeRequest(
  gitlab: FakeGitlabState,
  request: FakeGitlabRequest,
  url: URL,
  match: { readonly iid: number; readonly rest: string | undefined },
): Response {
  const found = gitlab.mergeRequests.get(match.iid)
  if (found === undefined) {
    return notFound("Merge Request")
  }
  if (match.rest === "/discussions" && request.method === "GET") {
    const discussions = gitlab.discussions.filter((entry) => entry.iid === match.iid)
    return pageReply(discussions.map(discussionJson), url, gitlab.options.pageSize)
  }
  if (match.rest === "/notes" && request.method === "POST") {
    return addHostNote(gitlab, match.iid, request)
  }
  if (match.rest === undefined && request.method === "GET") {
    return Response.json(mergeRequestJson(found, gitlab.options.projectId, gitlab.webRoot))
  }
  return notFound("Route")
}

function routeMember(gitlab: FakeGitlabState, userId: number): Response {
  const member = gitlab.members.get(userId)
  if (member === undefined) {
    return notFound("")
  }
  return Response.json(memberJson(member))
}

/** The fake's answer to `request`, whose token was already checked. */
export function routeFakeGitlab(
  gitlab: FakeGitlabState,
  request: FakeGitlabRequest,
  url: URL,
): Response {
  const prefix = `${API_ROOT}${encodeURIComponent(gitlab.options.project)}`
  if (!request.path.startsWith(`${prefix}/`)) {
    return notFound("Project")
  }
  const path = request.path.slice(prefix.length)
  const issueReply = routeIssues(gitlab, request, url, path)
  if (issueReply !== undefined) {
    return issueReply
  }
  if (path === "/merge_requests" && request.method === "GET") {
    return listRequests(gitlab, request, url)
  }
  if (path === "/merge_requests" && request.method === "POST") {
    return createRequest(gitlab, request)
  }
  const requestMatch = REQUEST_PATH.exec(path)?.groups
  if (requestMatch !== undefined) {
    return routeRequest(gitlab, request, url, {
      iid: Number(requestMatch.iid),
      rest: requestMatch.rest,
    })
  }
  const memberMatch = MEMBER_PATH.exec(path)?.groups
  if (memberMatch !== undefined && request.method === "GET") {
    return routeMember(gitlab, Number(memberMatch.userId))
  }
  return notFound("Route")
}
