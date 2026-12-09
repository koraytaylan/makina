/** The forge port for Azure DevOps Repos pull requests, over its REST API and the bounded HTTP client. */
import {
  type AzureCall,
  type AzureRepositoryConnection,
  azureGet,
  azureList,
  azurePost,
  pageEntries,
  pullRequestId,
  replyFailure,
  repositoryAddress,
  repositoryUrl,
} from "./azureApi.ts"
import { azureFeedback, postedCommentId, trustedReviewers } from "./azureFeedback.ts"
import { asRefusal } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import type { ChangeRequest, Forge, RequestDraft, RequestState } from "./forge.ts"
import { BRANCH_REF_PREFIX, OBJECT_ID_PATTERN } from "./gitRepository.ts"
import type { HttpLimits } from "./httpClient.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"

/** The status Azure DevOps answers a new pull request with when an active one for its branches exists. */
const CONFLICT_STATUS = 409
/** Azure DevOps' limit on a pull request's title, in characters. */
const MAX_TITLE_CHARACTERS = 400
/** Azure DevOps' limit on a pull request's description, in characters. */
const MAX_DESCRIPTION_CHARACTERS = 4000
/** The `mergeStatus` Azure DevOps reports when the source and target branches conflict. */
const CONFLICTS_MERGE_STATUS = "conflicts"
/** The query parameters of the pull request listing. */
const STATUS_PARAMETER = "searchCriteria.status"
const SOURCE_REF_PARAMETER = "searchCriteria.sourceRefName"
const ACTIVE_STATUS = "active"

/**
 * Azure DevOps' pull request statuses and what makina reads them as. The others it can report, such as
 * `notSet` and `all`, say nothing about where a request stands and fail the read.
 */
const REQUEST_STATES: ReadonlyMap<string, RequestState> = new Map([
  ["active", "open"],
  ["completed", "merged"],
  ["abandoned", "closed"],
])

/** A pull request reply as read, before its head is known: Azure DevOps names none until it has computed the merge. */
interface DescribedRequest {
  readonly number: number
  readonly url: string
  readonly state: RequestState
  readonly head: string | undefined
  readonly target: string
  readonly merged: string | undefined
  readonly conflicted: boolean
  /** The source branch's full ref name, or undefined when the reply names none. */
  readonly sourceRef: string | undefined
}

/** The commit a `{ commitId }` field names, undefined when absent or null, or the failure naming `field`. */
function optionalCommit(value: unknown, subject: string, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (!isPlainRecord(value)) {
    throw replyFailure(subject, `with a ${field} that is not a commit id`)
  }
  const commit = value.commitId
  if (typeof commit !== "string" || !OBJECT_ID_PATTERN.test(commit)) {
    throw replyFailure(subject, `with a ${field} that is not a commit id`)
  }
  return commit
}

/** The branch a pull request reply names as its target, or the failure of a reply that names none. */
function targetBranch(value: unknown, subject: string): string {
  if (
    typeof value === "string" &&
    value.startsWith(BRANCH_REF_PREFIX) &&
    value.length > BRANCH_REF_PREFIX.length
  ) {
    return value.slice(BRANCH_REF_PREFIX.length)
  }
  throw replyFailure(subject, "without a target branch (targetRefName)")
}

/** Whether Azure DevOps positively reports that the pull request conflicts with its target branch. */
function reportsConflict(reply: Record<string, unknown>, subject: string): boolean {
  const { mergeStatus } = reply
  if (mergeStatus === undefined) {
    return false
  }
  if (typeof mergeStatus !== "string") {
    throw replyFailure(subject, "with a merge status that is not text")
  }
  return mergeStatus === CONFLICTS_MERGE_STATUS
}

/** The pull request in `value` as read, or the failure naming the field it lacks. */
function describeRequest(
  value: unknown,
  subject: string,
  connection: AzureRepositoryConnection,
): DescribedRequest {
  if (!isPlainRecord(value)) {
    throw replyFailure(subject, "with something other than a pull request")
  }
  const number = value.pullRequestId
  if (!isPositiveSafeInteger(number)) {
    throw replyFailure(subject, "without a pull request number (pullRequestId)")
  }
  const state = REQUEST_STATES.get(String(value.status))
  if (typeof value.status !== "string" || state === undefined) {
    throw replyFailure(subject, "without a known status")
  }
  let sourceRef: string | undefined
  if (typeof value.sourceRefName === "string") {
    sourceRef = value.sourceRefName
  }
  return {
    number,
    url: `${repositoryAddress(connection)}/pullrequest/${number}`,
    state,
    head: optionalCommit(value.lastMergeSourceCommit, subject, "source commit"),
    target: targetBranch(value.targetRefName, subject),
    merged: optionalCommit(value.lastMergeCommit, subject, "merge commit"),
    conflicted: reportsConflict(value, subject),
    sourceRef,
  }
}

/** The tip of the source branch `ref`, for a pull request whose merge Azure DevOps has not computed yet. */
async function branchTip(
  call: AzureCall<AzureRepositoryConnection>,
  ref: string | undefined,
  subject: string,
): Promise<string> {
  if (ref === undefined || !ref.startsWith(BRANCH_REF_PREFIX)) {
    throw replyFailure(subject, "without a head commit or a source branch to read it from")
  }
  const name = ref.slice(BRANCH_REF_PREFIX.length)
  const url = repositoryUrl(call.connection, "/refs", { filter: `heads/${name}` })
  const refs = pageEntries(await azureGet(call, url), `the branch ${name}`)
  const found = refs.find((entry) => isPlainRecord(entry) && entry.name === ref)
  if (isPlainRecord(found)) {
    const { objectId } = found
    if (typeof objectId === "string" && OBJECT_ID_PATTERN.test(objectId)) {
      return objectId
    }
  }
  throw replyFailure(subject, `without a head commit, and the branch ${name} names none`)
}

/** The ChangeRequest of `described`, its head read from the source branch when the reply named none. */
async function completed(
  call: AzureCall<AzureRepositoryConnection>,
  described: DescribedRequest,
  subject: string,
): Promise<ChangeRequest> {
  const { number, url, state, target } = described
  const head = described.head ?? (await branchTip(call, described.sourceRef, subject))
  if (state === "merged") {
    return { number, url, state, head, target, merged: described.merged ?? head }
  }
  if (state === "open" && described.conflicted) {
    return { number, url, state, head, target, conflicted: true }
  }
  return { number, url, state, head, target }
}

/** Whether a listed pull request's source branch lives in a fork rather than the repository itself. */
function fromFork(value: unknown, subject: string): boolean {
  if (!isPlainRecord(value)) {
    throw replyFailure(subject, "with something other than a pull request")
  }
  return value.forkSource !== undefined && value.forkSource !== null
}

/** The active pull request of `branch` whose source is the repository itself, the lowest number when several are. */
async function findRequest(
  call: AzureCall<AzureRepositoryConnection>,
  branch: string,
): Promise<ChangeRequest | undefined> {
  const subject = `the active pull requests of the branch ${branch}`
  const ref = `${BRANCH_REF_PREFIX}${branch}`
  const query = { [STATUS_PARAMETER]: ACTIVE_STATUS, [SOURCE_REF_PARAMETER]: ref }
  const entries = await azureList(
    call,
    repositoryUrl(call.connection, "/pullrequests", query),
    subject,
  )
  const requests = entries
    .filter((entry) => !fromFork(entry, subject))
    .map((entry) => describeRequest(entry, subject, call.connection))
    .filter((request) => request.sourceRef === ref)
  const lowest = requests.reduce<DescribedRequest | undefined>((found, request) => {
    if (found === undefined || request.number < found.number) {
      return request
    }
    return found
  }, undefined)
  if (lowest === undefined) {
    return undefined
  }
  return completed(call, lowest, subject)
}

/** Open a pull request for `draft`, or answer the active one of its branches when Azure DevOps refuses a second. */
async function openRequest(
  call: AzureCall<AzureRepositoryConnection>,
  draft: RequestDraft,
): Promise<ChangeRequest> {
  const { branch, base, body, title } = draft
  const request = {
    sourceRefName: `${BRANCH_REF_PREFIX}${branch}`,
    targetRefName: `${BRANCH_REF_PREFIX}${base}`,
    title: excerpt(title, MAX_TITLE_CHARACTERS),
    description: excerpt(body, MAX_DESCRIPTION_CHARACTERS),
    isDraft: draft.draft,
  }
  let reply: unknown
  try {
    reply = await azurePost(call, repositoryUrl(call.connection, "/pullrequests"), request)
  } catch (error) {
    if (!(error instanceof HttpRequestError && error.status === CONFLICT_STATUS)) {
      throw error
    }
    const existing = await findRequest(call, branch)
    if (existing === undefined) {
      throw error
    }
    return existing
  }
  const subject = `the new pull request of the branch ${branch}`
  return completed(call, describeRequest(reply, subject, call.connection), subject)
}

async function readRequest(
  call: AzureCall<AzureRepositoryConnection>,
  number: number,
): Promise<ChangeRequest> {
  const id = pullRequestId(number)
  const subject = `the pull request ${id}`
  const reply = await azureGet(call, repositoryUrl(call.connection, `/pullrequests/${id}`))
  const described = describeRequest(reply, subject, call.connection)
  if (described.number !== id) {
    throw replyFailure(subject, `with the pull request ${described.number}`)
  }
  return completed(call, described, subject)
}

/**
 * Post `text` as a thread of one comment on the pull request `number`, resolved at once: an active
 * thread would trip a branch policy that holds the completion until every comment is resolved. The id of
 * that comment, as the feedback names it.
 */
async function comment(
  call: AzureCall<AzureRepositoryConnection>,
  number: number,
  text: string,
): Promise<string> {
  const id = pullRequestId(number)
  const thread = {
    comments: [{ parentCommentId: 0, content: text, commentType: "text" }],
    status: "closed",
  }
  const url = repositoryUrl(call.connection, `/pullrequests/${id}/threads`)
  return postedCommentId(
    await azurePost(call, url, thread),
    `the new thread on the pull request ${id}`,
  )
}

/**
 * The forge of one Azure DevOps repository. Only the people `reviewers` names, by their unique name, are
 * trusted for feedback: Azure DevOps does not say who may write to a repository. `limits` bounds every
 * request and is left out in production.
 */
function azureForge(
  connection: AzureRepositoryConnection,
  reviewers: readonly string[],
  limits?: HttpLimits,
): Forge {
  const reach = (signal: AbortSignal | undefined): AzureCall<AzureRepositoryConnection> => ({
    connection,
    limits,
    signal,
  })
  const trusted = trustedReviewers(reviewers)
  return {
    name: "Azure DevOps",
    requestNoun: "pull request",
    findRequest: (branch, signal) => findRequest(reach(signal), branch),
    openRequest: (draft, signal) => openRequest(reach(signal), draft),
    readRequest: (number, signal) => readRequest(reach(signal), number),
    feedback: (number, read, signal) => azureFeedback(reach(signal), trusted, number, read),
    comment: (number, text, signal) => comment(reach(signal), number, text),
    headRef: (number) => {
      pullRequestId(number)
      throw new Error(
        asRefusal(
          "Azure DevOps keeps no ref for a pull request's head, so a merged head that this repository no longer holds cannot be fetched",
        ),
      )
    },
  }
}

export { azureForge }
