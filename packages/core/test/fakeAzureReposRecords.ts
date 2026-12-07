/** The records the loopback Azure DevOps of `fakeAzureRepos.ts` holds, and the JSON its REST API renders them as. */

/** An Azure DevOps identity as a comment's author names it. */
interface FakeUser {
  readonly uniqueName: string
  readonly displayName?: string
  readonly id?: string
}

/** A pull request; `status` is Azure DevOps' own word, `active`, `completed` or `abandoned`. */
interface FakePullRequest {
  readonly id: number
  status: string
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly title: string
  readonly description: string
  readonly isDraft: boolean
  /** `lastMergeSourceCommit`: null before Azure DevOps has computed the merge, and then left out of the reply. */
  sourceCommit: string | null
  /** `lastMergeCommit`, null and left out until the merge is completed. */
  mergeCommit: string | null
  /** `mergeStatus`, null and left out when the reply names none. */
  mergeStatus: string | null
  /** Whether the source branch lives in a fork, which a reply shows as `forkSource`. */
  readonly fork: boolean
}

/** A comment to add: `at` is any timestamp text Azure DevOps could send, an offset included. */
interface FakeCommentInput {
  readonly author: FakeUser
  readonly content: string
  readonly at?: string
  /** `text` by default; `system` and `codeChange` are never feedback. */
  readonly type?: string
  readonly deleted?: boolean
}

interface FakeComment {
  readonly id: number
  readonly author: FakeUser
  content: string
  readonly at: string
  readonly type: string
  readonly deleted: boolean
}

interface FakeThread {
  readonly id: number
  readonly pullRequestId: number
  /** `active`, `closed`, `fixed`, `pending`...; null leaves it out of the reply, as a system thread has none. */
  status: string | null
  readonly file?: string
  readonly line?: number
  readonly deleted: boolean
  readonly comments: FakeComment[]
}

/** The web address of a repository's page; never requested. */
const WEB_HOST = "https://dev.azure.test"

function userJson(user: FakeUser): Record<string, unknown> {
  return {
    displayName: user.displayName ?? user.uniqueName,
    id: user.id ?? `guid-${user.uniqueName}`,
    uniqueName: user.uniqueName,
  }
}

/** A pull request as the REST API renders it. */
function pullRequestJson(request: FakePullRequest): Record<string, unknown> {
  const json: Record<string, unknown> = {
    pullRequestId: request.id,
    status: request.status,
    title: request.title,
    description: request.description,
    isDraft: request.isDraft,
    sourceRefName: `refs/heads/${request.sourceBranch}`,
    targetRefName: `refs/heads/${request.targetBranch}`,
    url: `${WEB_HOST}/_apis/git/pullRequests/${request.id}`,
  }
  if (request.mergeStatus !== null) {
    json.mergeStatus = request.mergeStatus
  }
  if (request.sourceCommit !== null) {
    json.lastMergeSourceCommit = { commitId: request.sourceCommit }
  }
  if (request.mergeCommit !== null) {
    json.lastMergeCommit = { commitId: request.mergeCommit }
  }
  if (request.fork) {
    json.forkSource = { repository: { name: "fork" } }
  }
  return json
}

function commentJson(comment: FakeComment): Record<string, unknown> {
  const json: Record<string, unknown> = {
    id: comment.id,
    parentCommentId: 0,
    author: userJson(comment.author),
    content: comment.content,
    publishedDate: comment.at,
    lastUpdatedDate: comment.at,
    commentType: comment.type,
  }
  if (comment.deleted) {
    json.isDeleted = true
  }
  return json
}

function threadJson(thread: FakeThread): Record<string, unknown> {
  const json: Record<string, unknown> = {
    id: thread.id,
    comments: thread.comments.map(commentJson),
    properties: {},
  }
  if (thread.status !== null) {
    json.status = thread.status
  }
  if (thread.deleted) {
    json.isDeleted = true
  }
  if (thread.file !== undefined) {
    const context: Record<string, unknown> = { filePath: `/${thread.file}` }
    if (thread.line !== undefined) {
      context.rightFileStart = { line: thread.line, offset: 1 }
    }
    json.threadContext = context
  }
  return json
}

export type { FakeComment, FakeCommentInput, FakePullRequest, FakeThread, FakeUser }
export { commentJson, pullRequestJson, threadJson, WEB_HOST }
