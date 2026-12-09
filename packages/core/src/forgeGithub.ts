/** The GitHub forge: a repository's pull requests over GitHub's REST API. */
import { HTML_URL_KEY, MERGE_COMMIT_SHA_KEY } from "./externalKeys.ts"
import type { ChangeRequest, Forge, RequestDraft, RequestState } from "./forge.ts"
import { commentNoteId, githubFeedback } from "./forgeGithubFeedback.ts"
import {
  type GithubApi,
  type GithubConnection,
  githubApi,
  githubNumber,
  malformedReply,
  optionalReplyString,
  replyInteger,
  replyRecord,
  replyString,
} from "./githubApi.ts"
import type { HttpLimits } from "./httpClient.ts"
import { HttpRequestError } from "./httpRequestError.ts"

/** What GitHub calls a request. */
const PULL_REQUEST_NOUN = "pull request"
/** The status GitHub answers a create with when validation failed, a pull request for the head existing among the causes. */
const UNPROCESSABLE_CONTENT = 422

function pullState(state: unknown, subject: string): "open" | "closed" {
  if (state !== "open" && state !== "closed") {
    throw malformedReply(subject, "a state of open or closed")
  }
  return state
}

/** The fields every pull request reply carries, listed or read alone. */
function pullRequestBase(value: unknown, subject: string) {
  const record = replyRecord(value, subject, "a pull request")
  const head = replyRecord(record.head, subject, "a head commit")
  const base = replyRecord(record.base, subject, "a base branch")
  const state = pullState(record.state, subject)
  return {
    record,
    number: replyInteger(record, "number", subject, "a number"),
    url: replyString(record, HTML_URL_KEY, subject, "a web URL"),
    head: replyString(head, "sha", subject, "a head commit"),
    target: replyString(base, "ref", subject, "a base branch"),
    state,
  }
}

/** A pull request as the listing gives it, which says nothing of its merge. */
function listedPullRequest(value: unknown, subject: string): ChangeRequest {
  const { number, url, head, target, state } = pullRequestBase(value, subject)
  return { number, url, head, target, state }
}

/**
 * A pull request as GitHub gives one alone: merged when GitHub says so, conflicted only when its
 * `mergeable` is false (null means GitHub has not computed it yet). The merge commit is read where
 * a reply names it: the API version this client asks for removed `merge_commit_sha` from every pull
 * request, so github.com names none and nothing may depend on it.
 */
function pullRequest(value: unknown, subject: string): ChangeRequest {
  const { record, number, url, head, target, state } = pullRequestBase(value, subject)
  if (typeof record.merged !== "boolean") {
    throw malformedReply(subject, "a merged flag")
  }
  if (
    record.mergeable !== null &&
    record.mergeable !== undefined &&
    typeof record.mergeable !== "boolean"
  ) {
    throw malformedReply(subject, "a mergeable flag")
  }
  const mergeCommit = optionalReplyString(record, MERGE_COMMIT_SHA_KEY, subject, "a merge commit")
  let request: ChangeRequest = {
    number,
    url,
    head,
    target,
    state: requestState(state, record.merged),
  }
  if (record.merged && mergeCommit !== undefined) {
    request = { ...request, merged: mergeCommit }
  }
  if (record.mergeable === false) {
    request = { ...request, conflicted: true }
  }
  return request
}

function requestState(state: "open" | "closed", merged: boolean): RequestState {
  if (merged) {
    return "merged"
  }
  return state
}

/** The open pull request whose head is `branch` of this repository, the lowest number when several are. */
async function findPullRequest(
  api: GithubApi,
  branch: string,
  signal: AbortSignal | undefined,
): Promise<ChangeRequest | undefined> {
  const subject = `the open pull requests of branch ${branch}`
  const query = { state: "open", head: `${api.owner}:${branch}` }
  const { items } = await api.list("/pulls", query, subject, signal)
  const requests = items.map((item) => listedPullRequest(item, subject))
  return requests.reduce<ChangeRequest | undefined>((lowest, request) => {
    if (lowest === undefined || request.number < lowest.number) {
      return request
    }
    return lowest
  }, undefined)
}

/**
 * Open the pull request of `draft`. When GitHub refuses it as unprocessable (as it does when one for the
 * head is open already), the open one for the branch is answered instead; with none, the refusal stands.
 */
async function openPullRequest(
  api: GithubApi,
  draft: RequestDraft,
  signal: AbortSignal | undefined,
): Promise<ChangeRequest> {
  const body = {
    title: draft.title,
    head: draft.branch,
    base: draft.base,
    body: draft.body,
    draft: draft.draft,
  }
  try {
    const reply = await api.send("POST", "/pulls", body, signal)
    return pullRequest(reply, `the new pull request of branch ${draft.branch}`)
  } catch (error) {
    if (!(error instanceof HttpRequestError && error.status === UNPROCESSABLE_CONTENT)) {
      throw error
    }
    const open = await findPullRequest(api, draft.branch, signal)
    if (open === undefined) {
      throw error
    }
    return open
  }
}

/** The forge of the GitHub repository `connection` names; refused when its repository is not `owner/name`. */
function githubForge(connection: GithubConnection, limits?: HttpLimits): Forge {
  const api = githubApi(connection, limits)
  return {
    name: "GitHub",
    requestNoun: PULL_REQUEST_NOUN,
    findRequest: (branch, signal) => findPullRequest(api, branch, signal),
    openRequest: (draft, signal) => openPullRequest(api, draft, signal),
    readRequest: async (number, signal) => {
      const valid = githubNumber(number, PULL_REQUEST_NOUN)
      const reply = await api.send("GET", `/pulls/${valid}`, undefined, signal)
      return pullRequest(reply, `the pull request ${valid}`)
    },
    feedback: async (number, past, signal) =>
      await githubFeedback(api, githubNumber(number, PULL_REQUEST_NOUN), past, signal),
    comment: async (number, text, signal) => {
      const valid = githubNumber(number, PULL_REQUEST_NOUN)
      const subject = `the new comment on pull request ${valid}`
      const reply = await api.send("POST", `/issues/${valid}/comments`, { body: text }, signal)
      return commentNoteId(replyRecord(reply, subject, "a comment"), subject)
    },
    headRef: (number) => `refs/pull/${githubNumber(number, PULL_REQUEST_NOUN)}/head`,
  }
}

export { githubForge }
