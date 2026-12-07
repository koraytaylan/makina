/** The REST API endpoints the loopback Azure DevOps of `fakeAzureRepos.ts` serves, over its in-memory state. */
import { isPlainRecord } from "../src/record.ts"
import type { FakeAzureReposRequest } from "./fakeAzureRepos.ts"
import { pullRequestJson, threadJson } from "./fakeAzureReposRecords.ts"
import {
  addPullRequest,
  type FakeAzureReposState,
  openThread,
  pullRequestOf,
} from "./fakeAzureReposState.ts"
import { BAD_REQUEST, NOT_FOUND, OK } from "./httpServer.ts"

/** Azure DevOps' answer to a pull request whose branches already have an active one (TF401179). */
const CONFLICT = 409
/** The page size a listing answers when it is asked for none. */
const DEFAULT_TOP = 100
/** A pull request path: its id and what follows. */
const REQUEST_PATH = /^\/pullrequests\/(?<id>\d+)(?<rest>\/threads)?$/u
/** The prefix of a branch's full ref name. */
const BRANCH_PREFIX = "refs/heads/"
/** The prefix of the refs listing's filter, relative to `refs/`. */
const HEADS_FILTER_PREFIX = "heads/"

function reply(body: unknown, status = OK): Response {
  return Response.json(body, { status })
}

function failure(message: string, status: number): Response {
  return reply({ message }, status)
}

function notFound(what: string): Response {
  return failure(`${what} was not found`, NOT_FOUND)
}

function recordBody(request: FakeAzureReposRequest): Record<string, unknown> {
  if (isPlainRecord(request.body)) {
    return request.body
  }
  return {}
}

/** The entries of one `$top`/`$skip` page, as `{ count, value }`. */
function pageReply(entries: readonly unknown[], request: FakeAzureReposRequest): Response {
  const top = Number(request.query.$top ?? DEFAULT_TOP)
  const skip = Number(request.query.$skip ?? 0)
  const value = entries.slice(skip, skip + top)
  return reply({ count: value.length, value })
}

function listRequests(azure: FakeAzureReposState, request: FakeAzureReposRequest): Response {
  const status = request.query["searchCriteria.status"]
  const source = request.query["searchCriteria.sourceRefName"]
  const entries = [...azure.pullRequests.values()]
    .filter((entry) => status === undefined || status === "all" || entry.status === status)
    .filter((entry) => source === undefined || `${BRANCH_PREFIX}${entry.sourceBranch}` === source)
    .sort((left, right) => right.id - left.id)
    .map(pullRequestJson)
  return pageReply(entries, request)
}

function stripPrefix(ref: unknown): string | undefined {
  if (typeof ref === "string" && ref.startsWith(BRANCH_PREFIX)) {
    return ref.slice(BRANCH_PREFIX.length)
  }
  return undefined
}

function createRequest(azure: FakeAzureReposState, request: FakeAzureReposRequest): Response {
  const body = recordBody(request)
  const branch = stripPrefix(body.sourceRefName)
  const target = stripPrefix(body.targetRefName)
  if (branch === undefined || target === undefined || typeof body.title !== "string") {
    return failure("TF401398: the pull request needs its branches and a title", BAD_REQUEST)
  }
  if (!azure.branches.has(branch)) {
    return failure(`TF401398: the branch ${branch} does not exist`, BAD_REQUEST)
  }
  const active = [...azure.pullRequests.values()].some(
    (entry) =>
      entry.status === "active" && entry.sourceBranch === branch && entry.targetBranch === target,
  )
  if (active) {
    return failure("TF401179: An active pull request for the source and target exists.", CONFLICT)
  }
  const id = addPullRequest(azure, {
    sourceBranch: branch,
    targetBranch: target,
    title: body.title,
    description: String(body.description ?? ""),
    isDraft: body.isDraft === true,
    sourceCommit: null,
    mergeStatus: "queued",
  })
  return reply(pullRequestJson(pullRequestOf(azure, id)), OK)
}

function addHostThread(
  azure: FakeAzureReposState,
  id: number,
  request: FakeAzureReposRequest,
): Response {
  const body = recordBody(request)
  const { comments } = body
  if (!Array.isArray(comments)) {
    return failure("the thread needs a comment with its content", BAD_REQUEST)
  }
  const [first] = comments
  if (!(isPlainRecord(first) && typeof first.content === "string")) {
    return failure("the thread needs a comment with its content", BAD_REQUEST)
  }
  const comment = {
    author: azure.options.botUser,
    content: first.content,
    type: String(first.commentType ?? "text"),
  }
  let status = "active"
  const { status: given } = body
  if (typeof given === "string") {
    status = given
  }
  const thread = openThread(azure, id, { status, deleted: false }, comment)
  return reply(threadJson(thread))
}

function routeRequest(
  azure: FakeAzureReposState,
  request: FakeAzureReposRequest,
  match: { readonly id: number; readonly rest: string | undefined },
): Response {
  const found = azure.pullRequests.get(match.id)
  if (found === undefined) {
    return notFound(`The pull request ${match.id}`)
  }
  if (match.rest === "/threads" && request.method === "GET") {
    const threads = azure.threads.filter((entry) => entry.pullRequestId === match.id)
    return reply({ count: threads.length, value: threads.map(threadJson) })
  }
  if (match.rest === "/threads" && request.method === "POST") {
    return addHostThread(azure, match.id, request)
  }
  if (match.rest === undefined && request.method === "GET") {
    return reply(pullRequestJson(found))
  }
  return notFound("The route")
}

function listRefs(azure: FakeAzureReposState, request: FakeAzureReposRequest): Response {
  const filter = request.query.filter ?? HEADS_FILTER_PREFIX
  const value = [...azure.branches]
    .map(([name, objectId]) => ({ name: `${BRANCH_PREFIX}${name}`, objectId }))
    .filter((entry) => entry.name.startsWith(`refs/${filter}`))
  return reply({ count: value.length, value })
}

/** The fake's answer to `request`, whose credential was already checked. */
export function routeFakeAzureRepos(
  azure: FakeAzureReposState,
  request: FakeAzureReposRequest,
): Response {
  const { collection, project, repository } = azure.options
  const prefix = [
    "",
    collection,
    encodeURIComponent(project),
    "_apis",
    "git",
    "repositories",
    encodeURIComponent(repository),
  ].join("/")
  if (!request.path.startsWith(`${prefix}/`)) {
    return notFound("The repository")
  }
  const path = request.path.slice(prefix.length)
  if (path === "/pullrequests" && request.method === "GET") {
    return listRequests(azure, request)
  }
  if (path === "/pullrequests" && request.method === "POST") {
    return createRequest(azure, request)
  }
  if (path === "/refs" && request.method === "GET") {
    return listRefs(azure, request)
  }
  const match = REQUEST_PATH.exec(path)?.groups
  if (match !== undefined) {
    return routeRequest(azure, request, { id: Number(match.id), rest: match.rest })
  }
  return notFound("The route")
}
