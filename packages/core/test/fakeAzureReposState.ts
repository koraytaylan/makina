/** The in-memory state of the loopback Azure DevOps of `fakeAzureRepos.ts` and the changes a test makes to it. */
import type {
  FakeComment,
  FakeCommentInput,
  FakePullRequest,
  FakeThread,
  FakeUser,
} from "./fakeAzureReposRecords.ts"

interface FakeAzureReposOptions {
  readonly project: string
  readonly repository: string
  readonly token: string
  /** The collection's path under the server: the organization's name. */
  readonly collection?: string
  /** The identity the token belongs to, who writes the comments the forge posts. */
  readonly botUser?: FakeUser
}

/** The fake's state, shared with its routes. */
interface FakeAzureReposState {
  readonly options: Required<FakeAzureReposOptions>
  readonly pullRequests: Map<number, FakePullRequest>
  readonly threads: FakeThread[]
  /** Branch names and their tips, which the refs listing and a new pull request read. */
  readonly branches: Map<string, string>
  readonly commentTime: (at: string | undefined) => string
}

/** A pull request to add: its source branch, and any field that differs from the defaults. */
type FakePullRequestInput = Partial<FakePullRequest> & { readonly sourceBranch: string }

/** The collection by default. */
const DEFAULT_COLLECTION = "org"
/** The token's identity by default. */
const DEFAULT_BOT: FakeUser = { uniqueName: "makina-bot@example.test" }
/** The time before the first comment added without one; each later comment is a second after. */
const FIRST_COMMENT_MS = Date.parse("2026-01-01T00:00:00Z")
/** Milliseconds between two comments added without a time. */
const COMMENT_SPACING_MS = 1000
/** The width of a SHA-1 commit id. */
const COMMIT_ID_WIDTH = 40

/** A commit id made of `seed`'s digits, so tests can predict it. */
function fakeCommit(seed: number): string {
  return String(seed).padStart(COMMIT_ID_WIDTH, "0")
}

function fakeAzureReposState(options: FakeAzureReposOptions): FakeAzureReposState {
  let clock = FIRST_COMMENT_MS
  return {
    options: {
      project: options.project,
      repository: options.repository,
      token: options.token,
      collection: options.collection ?? DEFAULT_COLLECTION,
      botUser: options.botUser ?? DEFAULT_BOT,
    },
    pullRequests: new Map(),
    threads: [],
    branches: new Map(),
    commentTime: (at) => {
      clock += COMMENT_SPACING_MS
      return at ?? new Date(clock).toISOString()
    },
  }
}

function existing<T>(found: T | undefined, what: string): T {
  if (found === undefined) {
    throw new Error(`the fake Azure DevOps holds no ${what}`)
  }
  return found
}

function pullRequestOf(azure: FakeAzureReposState, id: number): FakePullRequest {
  return existing(azure.pullRequests.get(id), `pull request ${id}`)
}

function threadOf(azure: FakeAzureReposState, pullRequest: number, id: number): FakeThread {
  const found = azure.threads.find(
    (entry) => entry.pullRequestId === pullRequest && entry.id === id,
  )
  return existing(found, `thread ${id} on pull request ${pullRequest}`)
}

/** Add a pull request (active, from the repository itself, to `main`, its branch at its own tip) and answer its id. */
function addPullRequest(azure: FakeAzureReposState, input: FakePullRequestInput): number {
  const id = azure.pullRequests.size + 1
  azure.pullRequests.set(id, {
    id,
    status: "active",
    targetBranch: "main",
    title: `Merge ${input.sourceBranch}`,
    description: "",
    isDraft: false,
    sourceCommit: fakeCommit(id),
    mergeCommit: null,
    mergeStatus: "succeeded",
    fork: false,
    ...input,
  })
  if (!azure.branches.has(input.sourceBranch)) {
    azure.branches.set(input.sourceBranch, input.sourceCommit ?? fakeCommit(id))
  }
  return id
}

/** Add `comment` to `thread`, with the next id in the thread and its own or the next time. */
function addComment(
  azure: FakeAzureReposState,
  thread: FakeThread,
  comment: FakeCommentInput,
): FakeComment {
  const added: FakeComment = {
    id: thread.comments.length + 1,
    author: comment.author,
    content: comment.content,
    at: azure.commentTime(comment.at),
    type: comment.type ?? "text",
    deleted: comment.deleted ?? false,
  }
  thread.comments.push(added)
  return added
}

/** A new thread on the pull request `id`, holding `first` when given. */
function openThread(
  azure: FakeAzureReposState,
  id: number,
  place: Pick<FakeThread, "status" | "file" | "line" | "deleted">,
  first: FakeCommentInput | undefined,
): FakeThread {
  pullRequestOf(azure, id)
  const threadIds = azure.threads.filter((entry) => entry.pullRequestId === id)
  const added: FakeThread = { ...place, id: threadIds.length + 1, pullRequestId: id, comments: [] }
  azure.threads.push(added)
  if (first !== undefined) {
    addComment(azure, added, first)
  }
  return added
}

/** What a test says of a thread it adds. */
interface ThreadKind {
  /** `active` by default; null leaves the status out of the reply. */
  readonly status?: string | null
  readonly file?: string
  readonly line?: number
  readonly deleted?: boolean
}

/** The changes a test makes to the threads between calls. */
function threadChanges(azure: FakeAzureReposState) {
  return {
    /** A thread opened by `comment`; answers its id. */
    addThread: (id: number, comment: FakeCommentInput, kind: ThreadKind = {}): number => {
      let status: string | null = "active"
      if ("status" in kind) {
        status = kind.status ?? null
      }
      const place = { status, file: kind.file, line: kind.line, deleted: kind.deleted ?? false }
      return openThread(azure, id, place, comment).id
    },
    /** A reply in the thread `thread`; answers the comment's id. */
    reply: (id: number, thread: number, comment: FakeCommentInput): number =>
      addComment(azure, threadOf(azure, id, thread), comment).id,
    /** A system comment by the token's identity, in a thread of its own with no status. */
    addSystemComment: (id: number, content: string, at?: string): void => {
      const comment = { author: azure.options.botUser, content, at, type: "system" }
      openThread(azure, id, { status: null, deleted: false }, comment)
    },
    setThreadStatus: (id: number, thread: number, status: string | null): void => {
      threadOf(azure, id, thread).status = status
    },
    /** The live record of one thread. */
    thread: (id: number, thread: number): FakeThread => threadOf(azure, id, thread),
  }
}

/** The changes a test makes to the pull requests and branches between calls. */
function requestChanges(azure: FakeAzureReposState) {
  const at = (id: number): FakePullRequest => pullRequestOf(azure, id)
  return {
    /** The live record of the pull request `id`. */
    pullRequest: at,
    addPullRequest: (input: FakePullRequestInput): number => addPullRequest(azure, input),
    /** Complete with the merge commit given; none leaves the reply without `lastMergeCommit`. */
    complete: (id: number, mergeCommit?: string): void => {
      const completed = at(id)
      completed.status = "completed"
      completed.mergeCommit = mergeCommit ?? null
    },
    abandon: (id: number): void => {
      at(id).status = "abandoned"
    },
    /** Any status word, such as `notSet`, for a reply makina must refuse. */
    setStatus: (id: number, status: string): void => {
      at(id).status = status
    },
    setHead: (id: number, sha: string | null): void => {
      at(id).sourceCommit = sha
    },
    setMergeStatus: (id: number, status: string | null): void => {
      at(id).mergeStatus = status
    },
    setBranch: (name: string, tip: string): void => {
      azure.branches.set(name, tip)
    },
    removeBranch: (name: string): void => {
      azure.branches.delete(name)
    },
  }
}

export type { FakeAzureReposOptions, FakeAzureReposState, FakePullRequestInput, ThreadKind }
export {
  addPullRequest,
  fakeAzureReposState,
  fakeCommit,
  openThread,
  pullRequestOf,
  requestChanges,
  threadChanges,
}
