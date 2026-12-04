/** The forge port for GitLab merge requests, over GitLab's REST API v4 and the bounded HTTP client. */
import { SOURCE_BRANCH_KEY, TARGET_BRANCH_KEY } from "./externalKeys.ts"
import type { ChangeRequest, Forge, RequestDraft } from "./forge.ts"
import {
  fromProjectItself,
  type GitlabCall,
  type GitlabConnection,
  gitlabGet,
  gitlabList,
  gitlabPost,
  parseMergeRequest,
  replyFailure,
  requestIid,
} from "./gitlabApi.ts"
import { gitlabFeedback } from "./gitlabFeedback.ts"
import { postedNoteId, withoutQuickActions } from "./gitlabNotes.ts"
import type { HttpLimits } from "./httpClient.ts"
import { HttpRequestError } from "./httpRequestError.ts"

/** The status GitLab answers a new merge request with when a conflicting one, such as an open one for its source branch, exists. */
const CONFLICT_STATUS = 409
/** The title prefix GitLab reads as a draft merge request. */
const DRAFT_PREFIX = "Draft: "

/** The open merge request of `branch` whose source is the project itself, the lowest iid when several are. */
async function findRequest(call: GitlabCall, branch: string): Promise<ChangeRequest | undefined> {
  const subject = `the open merge requests of the branch ${branch}`
  const query = { state: "opened", [SOURCE_BRANCH_KEY]: branch }
  const entries = await gitlabList(call, "/merge_requests", query, subject)
  const requests = entries
    .filter((entry) => fromProjectItself(entry, subject))
    .map((entry) => parseMergeRequest(entry, subject))
  return requests.reduce<ChangeRequest | undefined>((lowest, request) => {
    if (lowest === undefined || request.number < lowest.number) {
      return request
    }
    return lowest
  }, undefined)
}

/** Open a merge request for `draft`, or answer the open one of its branch when GitLab refuses a second. */
async function openRequest(call: GitlabCall, draft: RequestDraft): Promise<ChangeRequest> {
  const { branch, base, body, title } = draft
  let shown = title
  if (draft.draft) {
    shown = `${DRAFT_PREFIX}${title}`
  }
  const request = {
    [SOURCE_BRANCH_KEY]: branch,
    [TARGET_BRANCH_KEY]: base,
    title: shown,
    description: withoutQuickActions(body),
  }
  try {
    const reply = await gitlabPost(call, "/merge_requests", request)
    return parseMergeRequest(reply, `the new merge request of the branch ${branch}`)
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
}

async function readRequest(call: GitlabCall, number: number): Promise<ChangeRequest> {
  const iid = requestIid(number)
  const subject = `the merge request ${iid}`
  const request = parseMergeRequest(await gitlabGet(call, `/merge_requests/${iid}`), subject)
  if (request.number !== iid) {
    throw replyFailure(subject, `with the merge request ${request.number}`)
  }
  return request
}

/** Post `text` as a note on the merge request `number`; the id of that note, as the feedback names it. */
async function comment(call: GitlabCall, number: number, text: string): Promise<string> {
  const iid = requestIid(number)
  const body = withoutQuickActions(text)
  const reply = await gitlabPost(call, `/merge_requests/${iid}/notes`, { body })
  return postedNoteId(reply, `the new note on the merge request ${iid}`)
}

/** The forge of one GitLab project; `limits` bounds every request and is left out in production. */
function gitlabForge(connection: GitlabConnection, limits?: HttpLimits): Forge {
  const reach = (signal: AbortSignal | undefined): GitlabCall => ({ connection, limits, signal })
  return {
    name: "GitLab",
    requestNoun: "merge request",
    findRequest: (branch, signal) => findRequest(reach(signal), branch),
    openRequest: (draft, signal) => openRequest(reach(signal), draft),
    readRequest: (number, signal) => readRequest(reach(signal), number),
    feedback: (number, past, signal) => gitlabFeedback(reach(signal), number, past),
    comment: (number, text, signal) => comment(reach(signal), number, text),
    headRef: (number) => `refs/merge-requests/${requestIid(number)}/head`,
  }
}

export { gitlabForge }
