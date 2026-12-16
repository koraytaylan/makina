/** The REST endpoints the loopback GitHub (`fakeGithub.ts`) serves, over its in-memory store. */
import { PER_PAGE_KEY, STATE_REASON_KEY } from "../src/externalKeys.ts"
import { isPlainRecord } from "../src/record.ts"
import { blockersJson } from "./fakeGithubDependencies.ts"
import { type FakePerson, readPermission } from "./fakeGithubPeople.ts"
import { openPull } from "./fakeGithubPulls.ts"
import {
  commentJson,
  type FakeStore,
  listedPullJson,
  milestoneTable,
  pullJson,
  reviewCommentJson,
  reviewJson,
  stamp,
  takeId,
  type WebSite,
} from "./fakeGithubState.ts"
import { relatedIssueJson, subIssuesJson } from "./fakeGithubSubIssues.ts"
import { CREATED, jsonReply, NOT_FOUND, OK, UNPROCESSABLE_CONTENT } from "./httpServer.ts"

/** GitHub's default `per_page`. */
const DEFAULT_PAGE_SIZE = 30

/** One request under `/repos/<owner>/<name>`. */
interface RepositoryRequest {
  readonly method: string
  /** The path after the repository's own prefix, such as `/pulls/7`. */
  readonly path: string
  readonly url: URL
  readonly body: unknown
}

interface RouteContext {
  readonly store: FakeStore
  readonly site: WebSite
  readonly owner: string
  /** The largest page served, whatever `per_page` asks. */
  readonly pageSize: number
  /** The account the token belongs to, the author of what the adapters post. */
  readonly viewer: FakePerson
}

type Handler = (request: RepositoryRequest, number: number, context: RouteContext) => Response

interface Route {
  readonly method: string
  readonly pattern: RegExp
  readonly handler: Handler
}

/** The request's JSON object body, or an empty one. */
function bodyRecord(request: RepositoryRequest): Record<string, unknown> {
  if (isPlainRecord(request.body)) {
    return request.body
  }
  return {}
}

function notFound(): Response {
  return jsonReply({ message: "Not Found" }, NOT_FOUND)
}

/** One page of `items` by `page` and `per_page`, with a `Link` to the next page when there is one. */
function paged(
  items: readonly unknown[],
  request: RepositoryRequest,
  context: RouteContext,
): Response {
  const asked = Number(request.url.searchParams.get(PER_PAGE_KEY) ?? DEFAULT_PAGE_SIZE)
  const size = Math.min(asked, context.pageSize)
  const page = Number(request.url.searchParams.get("page") ?? 1)
  const start = (page - 1) * size
  const headers: Record<string, string> = {}
  if (start + size < items.length) {
    const next = new URL(request.url)
    next.searchParams.set("page", String(page + 1))
    headers.link = `<${next.toString()}>; rel="next"`
  }
  return jsonReply(items.slice(start, start + size), OK, headers)
}

/** Whether `updatedAt` passes the listing's `since`, which is by update time. */
function sinceAllows(request: RepositoryRequest, updatedAt: string): boolean {
  const since = request.url.searchParams.get("since")
  return since === null || updatedAt >= since
}

function newestFirst(request: RepositoryRequest): boolean {
  return request.url.searchParams.get("direction") !== "asc"
}

function stateAllows(request: RepositoryRequest, state: "open" | "closed"): boolean {
  const asked = request.url.searchParams.get("state") ?? "open"
  return asked === "all" || asked === state
}

const listPulls: Handler = (request, _number, context) => {
  const head = request.url.searchParams.get("head")
  const pulls = [...context.store.pulls.values()]
    .filter((pull) => stateAllows(request, pull.state))
    .filter((pull) => head === null || head === `${context.owner}:${pull.branch}`)
    .sort((left, right) => left.number - right.number)
  if (newestFirst(request)) {
    pulls.reverse()
  }
  return paged(
    pulls.map((pull) => listedPullJson(pull, context.site)),
    request,
    context,
  )
}

function validationFailed(errors: readonly Record<string, string>[]): Response {
  return jsonReply({ message: "Validation Failed", errors }, UNPROCESSABLE_CONTENT)
}

const createPull: Handler = (request, _number, context) => {
  const body = bodyRecord(request)
  const branch = String(body.head)
  const sha = context.store.branches.get(branch)
  if (sha === undefined) {
    return validationFailed([{ resource: "PullRequest", field: "head", code: "invalid" }])
  }
  const open = [...context.store.pulls.values()].find(
    (pull) => pull.branch === branch && pull.state === "open",
  )
  if (open !== undefined) {
    const message = `A pull request already exists for ${context.owner}:${branch}.`
    return validationFailed([{ resource: "PullRequest", code: "custom", message }])
  }
  const number = openPull(context.store, {
    branch,
    base: String(body.base),
    title: String(body.title),
    body: String(body.body ?? ""),
    draft: body.draft === true,
  })
  return jsonReply(pullJson(context.store.pulls.get(number) ?? fail(), context.site), CREATED)
}

function fail(): never {
  throw new Error("the fake GitHub lost a pull request it just created")
}

const readPull: Handler = (_request, number, context) => {
  const pull = context.store.pulls.get(number)
  if (pull === undefined) {
    return notFound()
  }
  return jsonReply(pullJson(pull, context.site))
}

const listReviews: Handler = (request, number, context) =>
  paged(
    context.store.reviews.filter((review) => review.pull === number).map(reviewJson),
    request,
    context,
  )

const listReviewComments: Handler = (request, number, context) =>
  paged(
    context.store.reviewComments
      .filter((comment) => comment.pull === number && sinceAllows(request, comment.updatedAt))
      .map(reviewCommentJson),
    request,
    context,
  )

const listComments: Handler = (request, number, context) =>
  paged(
    context.store.comments
      .filter((comment) => comment.issue === number && sinceAllows(request, comment.updatedAt))
      .map(commentJson),
    request,
    context,
  )

const createComment: Handler = (request, number, context) => {
  if (!context.store.issues.has(number)) {
    return notFound()
  }
  const body = String(bodyRecord(request).body ?? "")
  const at = stamp(context.store)
  const comment = {
    ...{ id: takeId(context.store), issue: number, author: context.viewer, body },
    ...{ createdAt: at, updatedAt: at },
  }
  context.store.comments.push(comment)
  return jsonReply(commentJson(comment), CREATED)
}

/** GitHub's `assignee`: `*` any assignee, `none` no assignee, else the login, case ignored. */
function assigneeAllows(request: RepositoryRequest, assignees: readonly string[]): boolean {
  const wanted = request.url.searchParams.get("assignee")
  if (wanted === null) {
    return true
  }
  if (wanted === "*" || wanted === "none") {
    return assignees.length > 0 === (wanted === "*")
  }
  return assignees.some((login) => login.toLowerCase() === wanted.toLowerCase())
}

function milestoneAllows(
  request: RepositoryRequest,
  issueMilestone: string | null,
  numbers: ReadonlyMap<string, number>,
): boolean {
  const wanted = request.url.searchParams.get("milestone")
  if (wanted === null) {
    return true
  }
  for (const [title, number] of numbers) {
    if (String(number) === wanted) {
      return issueMilestone === title
    }
  }
  return false
}

const listMilestones: Handler = (request, _number, context) => {
  const entries = [...milestoneTable(context.store).entries()].map(([title, number]) => ({
    number,
    title,
  }))
  return paged(entries, request, context)
}

const listIssues: Handler = (request, _number, context) => {
  const labels = (request.url.searchParams.get("labels") ?? "").split(",").filter((l) => l !== "")
  const numbers = milestoneTable(context.store)
  const issues = [...context.store.issues.values()]
    .filter((issue) => stateAllows(request, issue.state) && sinceAllows(request, issue.updatedAt))
    .filter((issue) => labels.every((label) => issue.labels.includes(label)))
    .filter((issue) => assigneeAllows(request, issue.assignees))
    .filter((issue) => milestoneAllows(request, issue.milestone, numbers))
    .sort((left, right) => left.number - right.number)
  if (newestFirst(request)) {
    issues.reverse()
  }
  return paged(
    issues.map((issue) => relatedIssueJson(context.store, issue, context.site)),
    request,
    context,
  )
}

const listSubIssues: Handler = (request, number, context) =>
  paged(subIssuesJson(context.store, number, context.site), request, context)

const listBlockedBy: Handler = (request, number, context) => {
  const { store, site } = context
  const status = store.issues.get(number)?.dependenciesStatus ?? store.dependenciesStatus
  if (status !== undefined) {
    return jsonReply({ message: "Dependencies are not served" }, status)
  }
  if (!store.issues.has(number)) {
    return notFound()
  }
  return paged(blockersJson(store, number, site), request, context)
}

const readIssue: Handler = (_request, number, context) => {
  const issue = context.store.issues.get(number)
  if (issue === undefined) {
    return notFound()
  }
  return jsonReply(relatedIssueJson(context.store, issue, context.site))
}

const updateIssue: Handler = (request, number, context) => {
  const issue = context.store.issues.get(number)
  if (issue === undefined || !isPlainRecord(request.body)) {
    return notFound()
  }
  const { state } = request.body
  if ((state === "open" || state === "closed") && state !== issue.state) {
    const reason = request.body[STATE_REASON_KEY]
    issue.state = state
    issue.stateReason = null
    if (typeof reason === "string") {
      issue.stateReason = reason
    }
  }
  issue.updatedAt = stamp(context.store)
  return jsonReply(relatedIssueJson(context.store, issue, context.site))
}

const ROUTES: readonly Route[] = [
  { method: "GET", pattern: /^\/pulls$/u, handler: listPulls },
  { method: "POST", pattern: /^\/pulls$/u, handler: createPull },
  { method: "GET", pattern: /^\/pulls\/(?<number>\d+)$/u, handler: readPull },
  { method: "GET", pattern: /^\/pulls\/(?<number>\d+)\/reviews$/u, handler: listReviews },
  { method: "GET", pattern: /^\/pulls\/(?<number>\d+)\/comments$/u, handler: listReviewComments },
  { method: "GET", pattern: /^\/collaborators\/[^/]+\/permission$/u, handler: readPermission },
  { method: "GET", pattern: /^\/issues$/u, handler: listIssues },
  { method: "GET", pattern: /^\/milestones$/u, handler: listMilestones },
  { method: "GET", pattern: /^\/issues\/(?<number>\d+)$/u, handler: readIssue },
  { method: "PATCH", pattern: /^\/issues\/(?<number>\d+)$/u, handler: updateIssue },
  { method: "GET", pattern: /^\/issues\/(?<number>\d+)\/sub_issues$/u, handler: listSubIssues },
  {
    method: "GET",
    pattern: /^\/issues\/(?<number>\d+)\/dependencies\/blocked_by$/u,
    handler: listBlockedBy,
  },
  { method: "GET", pattern: /^\/issues\/(?<number>\d+)\/comments$/u, handler: listComments },
  { method: "POST", pattern: /^\/issues\/(?<number>\d+)\/comments$/u, handler: createComment },
]

/** The answer to one repository request, 404 for an endpoint the fake does not serve. */
function answer(request: RepositoryRequest, context: RouteContext): Response {
  for (const route of ROUTES) {
    const match = route.pattern.exec(request.path)
    if (match !== null && route.method === request.method) {
      return route.handler(request, Number(match.groups?.number ?? 0), context)
    }
  }
  return notFound()
}

export type { RepositoryRequest, RouteContext }
export { answer, notFound }
