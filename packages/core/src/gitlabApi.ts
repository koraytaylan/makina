/**
 * GitLab's REST API v4 as the GitLab forge and work source reach it: the project's URLs, the requests
 * that carry its access token, the guard that turns a merge request reply into a ChangeRequest, and
 * the guard of an issue key.
 */
import { asRefusal } from "./errorMessage.ts"
import {
  DETAILED_MERGE_STATUS_KEY,
  DIFF_REFS_KEY,
  HAS_CONFLICTS_KEY,
  HEAD_SHA_KEY,
  MERGE_COMMIT_SHA_KEY,
  PER_PAGE_KEY,
  PRIVATE_TOKEN_HEADER,
  PROJECT_ID_KEY,
  SOURCE_PROJECT_ID_KEY,
  SQUASH_COMMIT_SHA_KEY,
  TARGET_BRANCH_KEY,
  USER_AGENT_HEADER,
  WEB_URL_KEY,
} from "./externalKeys.ts"
import type { ChangeRequest, RequestState } from "./forge.ts"
import { OBJECT_ID_PATTERN } from "./gitRepository.ts"
import {
  type HttpLimits,
  MAX_SERVICE_PAGES,
  nextPageUrl,
  type ServiceRequest,
  servicePages,
  serviceRequest,
} from "./httpClient.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import type { WorkItemScan } from "./workSource.ts"

/** One GitLab project as makina reaches it; `token` is the secret itself and is never logged. */
interface GitlabConnection {
  /** The API root, ending in `/api/v4`. */
  readonly apiUrl: string
  /** The project's full path, `group/subgroup/name`. */
  readonly project: string
  readonly token: string
}

/** One request's reach: the connection, the HTTP bounds every request to it keeps, and the caller's signal. */
interface GitlabCall {
  readonly connection: GitlabConnection
  readonly limits: HttpLimits | undefined
  readonly signal: AbortSignal | undefined
}

const SERVICE = "GitLab"
/** The generic client name every request carries, naming no person and no contact. */
const USER_AGENT = "makina"
/** Entries per listing page: the most GitLab's offset pagination serves. */
const PAGE_SIZE = 100
/** The `detailed_merge_status` GitLab reports when the source and target branches conflict. */
const CONFLICT_STATUS = "conflict"

/**
 * GitLab's merge request states and what makina reads them as. `locked` is GitLab's short-lived state
 * while a merge is in progress: not merged yet, so open until a later read sees it merged.
 */
const REQUEST_STATES: ReadonlyMap<string, RequestState> = new Map([
  ["opened", "open"],
  ["locked", "open"],
  ["merged", "merged"],
  ["closed", "closed"],
])

/** Trailing slashes of an API root. */
const TRAILING_SLASHES = /\/+$/u
/** An issue iid as a work item key holds it: digits only, no leading zero, within a safe integer. */
const IID_TEXT = /^[1-9][0-9]{0,14}$/u

/** `number` when it is a positive safe integer, the only shape a merge request iid has; refused otherwise. */
function requestIid(number: number): number {
  if (!isPositiveSafeInteger(number)) {
    throw new Error(
      asRefusal(`the GitLab merge request number ${String(number)} is not a positive whole number`),
    )
  }
  return number
}

/** The iid a work item key holds, refused unless the key is digits only, so it can stand in a URL's path. */
function issueKeyIid(key: string): number {
  if (!IID_TEXT.test(key)) {
    throw new Error(asRefusal(`the GitLab issue key "${key}" is not an issue number`))
  }
  return Number(key)
}

/** The URL of `path` under the project, its full path URL-encoded as one segment, with `query`. */
function projectUrl(
  connection: GitlabConnection,
  path: string,
  query: Readonly<Record<string, string>> = {},
): string {
  const root = connection.apiUrl.replace(TRAILING_SLASHES, () => "")
  const url = new URL(`${root}/projects/${encodeURIComponent(connection.project)}${path}`)
  for (const [name, value] of Object.entries(query)) {
    url.searchParams.set(name, value)
  }
  return url.href
}

function gitlabRequest(
  call: GitlabCall,
  method: "GET" | "POST" | "PUT",
  url: string,
  body?: unknown,
): ServiceRequest {
  const headers = {
    [PRIVATE_TOKEN_HEADER]: call.connection.token,
    [USER_AGENT_HEADER]: USER_AGENT,
  }
  return { service: SERVICE, method, url, headers, body, signal: call.signal }
}

/** The JSON body of `GET path` under the project. */
async function gitlabGet(call: GitlabCall, path: string): Promise<unknown> {
  const url = projectUrl(call.connection, path)
  return (await serviceRequest(gitlabRequest(call, "GET", url), call.limits)).body
}

/** The JSON body of `POST path` under the project with `body`. */
async function gitlabPost(call: GitlabCall, path: string, body: unknown): Promise<unknown> {
  const url = projectUrl(call.connection, path)
  return (await serviceRequest(gitlabRequest(call, "POST", url, body), call.limits)).body
}

/** The JSON body of `PUT path` under the project with `body`. */
async function gitlabPut(call: GitlabCall, path: string, body: unknown): Promise<unknown> {
  const url = projectUrl(call.connection, path)
  return (await serviceRequest(gitlabRequest(call, "PUT", url, body), call.limits)).body
}

/**
 * Follow the listing's Link headers. Only an issue queue that can resume by page may return a
 * partial listing. Rebuild the next poll's request from the configured project and query.
 */
async function gitlabList(
  call: GitlabCall,
  path: string,
  query: Readonly<Record<string, string>>,
  target: string | { readonly subject: string; readonly scan: WorkItemScan | undefined },
): Promise<readonly unknown[]> {
  let listing: string
  let scan: WorkItemScan | undefined
  if (typeof target === "string") {
    listing = target
  } else {
    ;({ subject: listing, scan } = target)
  }
  const params: Record<string, string> = { ...query, [PER_PAGE_KEY]: String(PAGE_SIZE) }
  if (scan !== undefined && scan.firstPage > 1) {
    params.page = String(scan.firstPage)
  }
  const url = projectUrl(call.connection, path, params)
  const { pages, truncated } = await servicePages(
    gitlabRequest(call, "GET", url),
    (reply, request) => {
      const next = nextPageUrl(reply)
      if (next === undefined) {
        return
      }
      return { ...request, url: next }
    },
    call.limits,
  )
  if (truncated) {
    if (scan === undefined) {
      throw new Error(`GitLab listed ${listing} on more than ${MAX_SERVICE_PAGES} pages`)
    }
    scan.nextPage = scan.firstPage + MAX_SERVICE_PAGES
  }
  return pages.flatMap((page) => {
    if (!Array.isArray(page.body)) {
      throw new Error(`GitLab answered ${listing} with a page that is not a list`)
    }
    return page.body
  })
}

/** The failure of a reply about `subject` that lacks what `missing` names. */
function replyFailure(subject: string, missing: string): Error {
  return new Error(`GitLab answered ${subject} ${missing}`)
}

/** A commit field that is absent or null before the merge, or an object id. */
function optionalCommit(value: unknown, subject: string, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== "string" || !OBJECT_ID_PATTERN.test(value)) {
    throw replyFailure(subject, `with a ${field} that is not a commit id`)
  }
  return value
}

/** The commit the merge put on the target branch: the squash commit, else the merge commit, else the head a fast-forward put there. */
function mergedCommit(reply: Record<string, unknown>, subject: string, head: string): string {
  const squash = optionalCommit(reply[SQUASH_COMMIT_SHA_KEY], subject, "squash commit")
  const merge = optionalCommit(reply[MERGE_COMMIT_SHA_KEY], subject, "merge commit")
  return squash ?? merge ?? head
}

/** Whether GitLab positively reports that the merge request conflicts with its target branch. */
function reportsConflict(reply: Record<string, unknown>, subject: string): boolean {
  const hasConflicts = reply[HAS_CONFLICTS_KEY]
  if (hasConflicts !== undefined && hasConflicts !== null && typeof hasConflicts !== "boolean") {
    throw replyFailure(subject, "without a conflict flag")
  }
  const detailed = reply[DETAILED_MERGE_STATUS_KEY]
  if (detailed !== undefined && detailed !== null && typeof detailed !== "string") {
    throw replyFailure(subject, "with a detailed merge status that is not text")
  }
  return hasConflicts === true || detailed === CONFLICT_STATUS
}

/** The head commit id of a merge request, falling back to `diff_refs.head_sha` when `sha` is null. */
function headCommit(reply: Record<string, unknown>, subject: string): string {
  const { sha } = reply
  if (typeof sha === "string" && OBJECT_ID_PATTERN.test(sha)) {
    return sha
  }
  if (sha === undefined || sha === null) {
    const diffRefs = reply[DIFF_REFS_KEY]
    if (isPlainRecord(diffRefs)) {
      const refSha = diffRefs[HEAD_SHA_KEY]
      if (typeof refSha === "string" && OBJECT_ID_PATTERN.test(refSha)) {
        return refSha
      }
    }
  }
  throw replyFailure(subject, "without a head commit")
}

/** The merge request record in `value`, its iid and web address, or the failure naming what is missing. */
function requestIdentity(
  value: unknown,
  subject: string,
): { readonly reply: Record<string, unknown>; readonly number: number; readonly url: string } {
  if (!isPlainRecord(value)) {
    throw replyFailure(subject, "with something other than a merge request")
  }
  const { iid } = value
  if (!isPositiveSafeInteger(iid)) {
    throw replyFailure(subject, "without a merge request number (iid)")
  }
  const url = value[WEB_URL_KEY]
  if (typeof url !== "string" || url === "") {
    throw replyFailure(subject, "without a web address")
  }
  return { reply: value, number: iid, url }
}

/** The ChangeRequest a merge request reply about `subject` describes, or the failure naming the field it lacks. */
function parseMergeRequest(value: unknown, subject: string): ChangeRequest {
  const { reply, number, url } = requestIdentity(value, subject)
  const state = REQUEST_STATES.get(String(reply.state))
  if (typeof reply.state !== "string" || state === undefined) {
    throw replyFailure(subject, "without a known state")
  }
  const head = headCommit(reply, subject)
  const target = reply[TARGET_BRANCH_KEY]
  if (typeof target !== "string" || target === "") {
    throw replyFailure(subject, "without a target branch")
  }
  const conflicted = reportsConflict(reply, subject)
  if (state === "merged") {
    return { number, url, state, head, target, merged: mergedCommit(reply, subject, head) }
  }
  if (state === "open" && conflicted) {
    return { number, url, state, head, target, conflicted: true }
  }
  return { number, url, state, head, target }
}

/** Whether a listed merge request's source branch lives in the project itself rather than a fork. */
function fromProjectItself(value: unknown, subject: string): boolean {
  if (!isPlainRecord(value)) {
    throw replyFailure(subject, "with something other than a merge request")
  }
  const source = value[SOURCE_PROJECT_ID_KEY]
  const target = value[PROJECT_ID_KEY]
  if (!(isPositiveSafeInteger(source) && isPositiveSafeInteger(target))) {
    throw replyFailure(subject, "without its source and target project ids")
  }
  return source === target
}

export type { GitlabCall, GitlabConnection }
export {
  fromProjectItself,
  gitlabGet,
  gitlabList,
  gitlabPost,
  gitlabPut,
  issueKeyIid,
  parseMergeRequest,
  replyFailure,
  requestIid,
}
