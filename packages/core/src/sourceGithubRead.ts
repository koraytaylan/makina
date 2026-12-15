/**
 * A GitHub issue read whole: the comments the repository's own people wrote on it and on each of its
 * open sub-issues, and which open sub-issue waits for which, by GitHub's issue dependencies.
 */
import { excerpt } from "./excerpt.ts"
import {
  type GithubApi,
  type GithubListing,
  githubKeyNumber,
  optionalReplyString,
  replyInteger,
  replyRecord,
  truncatedListing,
} from "./githubApi.ts"
import { chosenAuthor } from "./githubAuthor.ts"
import { NOT_FOUND_STATUS } from "./httpAttempt.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { mapBounded } from "./sequential.ts"
import { type RepliedIssue, repliedIssue } from "./sourceGithubIssue.ts"
import { inRepositoryOf } from "./sourceGithubParts.ts"
import type { WorkItem, WorkItemPart } from "./workSource.ts"

/** Cached repository-level capabilities discovered while reading issues. */
interface DependenciesState {
  unavailable: boolean
}

/** Requests in flight at once while an item is read. */
const READ_CONCURRENCY = 4
/** Cap on one comment's text, in UTF-16 code units. */
const MAX_COMMENT_CHARACTERS = 4000
/** Cap on the comments kept for one issue; the newest are kept and older ones dropped. */
const MAX_COMMENTS = 30
/** The status of a resource that is gone for good. */
const GONE_STATUS = 410
/** The statuses of a server that has no issue dependencies API: not found, or gone. */
const DEPENDENCIES_UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([
  NOT_FOUND_STATUS,
  GONE_STATUS,
])
/** What a key names on GitHub. */
const ISSUE_NOUN = "issue"

/** One comment of a listing, as far as the source reads it. */
interface RepliedComment {
  /** The comment's id as text, which a posted comment's id is told by. */
  readonly id: string
  /** Whether a person the repository's owners chose wrote it, and no bot. */
  readonly trusted: boolean
  readonly body: string
}

/** What one issue's reading found: its trusted comments and, for a part, what it waits for. */
interface IssueReading {
  readonly comments: readonly string[]
  readonly blockedBy: readonly string[]
}

/** What reading the open parts of an item compares their blockers with. */
interface PartScope {
  /** The issue of the item, which every part lies in the repository of. */
  readonly issue: RepliedIssue
  /** The keys of the item's open parts, in the parts' order. */
  readonly openKeys: readonly string[]
}

function repliedComment(value: unknown, subject: string): RepliedComment {
  const record = replyRecord(value, subject, "a comment")
  return {
    id: String(replyInteger(record, "id", subject, "a comment id")),
    trusted: chosenAuthor(record, subject) !== undefined,
    body: optionalReplyString(record, "body", subject, "a comment body") ?? "",
  }
}

/**
 * The trusted comments of issue `number`, oldest first, each bounded, at most the newest
 * {@link MAX_COMMENTS}: those a person the repository's owners chose wrote, that `own` does not name
 * and that say something.
 * @throws {HttpRequestError} When the listing fails, stops at the page cap or holds a malformed entry.
 */
async function trustedComments(
  api: GithubApi,
  number: number,
  own: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<string[]> {
  const subject = `the comments of issue ${number}`
  const { items, truncated } = await api.list(`/issues/${number}/comments`, {}, subject, signal)
  if (truncated) {
    throw truncatedListing(subject)
  }
  return items
    .map((value) => repliedComment(value, subject))
    .filter((comment) => comment.trusted && !own.has(comment.id) && comment.body.trim() !== "")
    .slice(-MAX_COMMENTS)
    .map((comment) => excerpt(comment.body, MAX_COMMENT_CHARACTERS))
}

/**
 * The keys of the open parts of `scope` that issue `key` waits for, in the parts' order: another
 * open part that lies in the item's repository. A server without the dependencies API answers none.
 * @throws {HttpRequestError} When the listing fails any other way, stops at the page cap or holds a
 * malformed issue.
 */
async function blockingParts(
  api: GithubApi,
  key: string,
  context: { readonly scope: PartScope; readonly dependenciesState?: DependenciesState },
  signal: AbortSignal,
): Promise<string[]> {
  if (context.dependenciesState?.unavailable) {
    return []
  }
  const subject = `the issues blocking issue ${key}`
  let listed: GithubListing
  try {
    listed = await api.list(`/issues/${key}/dependencies/blocked_by`, {}, subject, signal)
  } catch (error) {
    if (
      error instanceof HttpRequestError &&
      DEPENDENCIES_UNAVAILABLE_STATUSES.has(error.status ?? 0)
    ) {
      if (context.dependenciesState !== undefined) {
        context.dependenciesState.unavailable = true
      }
      return []
    }
    throw error
  }
  if (listed.truncated) {
    throw truncatedListing(subject)
  }
  const blockers = new Set(
    listed.items.flatMap((value) => {
      const blocker = repliedIssue(value, subject)
      if (blocker === undefined || !inRepositoryOf(context.scope.issue, blocker)) {
        return []
      }
      return [blocker.key]
    }),
  )
  return context.scope.openKeys.filter((other) => other !== key && blockers.has(other))
}

/** One HTTP read task for either the comments of a unit or the blockers of an open part. */
type ReadTask =
  | { readonly kind: "comments"; readonly key: string; readonly number: number }
  | { readonly kind: "blockedBy"; readonly key: string }

/** Collects comments and blockers for the item and all open parts under one concurrency bound. */
async function readAllUnits(
  api: GithubApi,
  item: WorkItem,
  context: {
    readonly own: ReadonlySet<string>
    readonly scope: PartScope | undefined
    readonly dependenciesState: DependenciesState | undefined
  },
  signal: AbortSignal | undefined,
): Promise<{ readonly itemComments: string[]; readonly partReadings: Map<string, IssueReading> }> {
  const { scope, dependenciesState } = context
  const openKeys = scope?.openKeys ?? []
  const tasks: ReadTask[] = [
    { kind: "comments", key: item.key, number: githubKeyNumber(item.key, ISSUE_NOUN) },
  ]
  for (const key of openKeys) {
    tasks.push({ kind: "comments", key, number: githubKeyNumber(key, ISSUE_NOUN) })
    if (scope !== undefined) {
      tasks.push({ kind: "blockedBy", key })
    }
  }
  const bounds: { parent?: AbortSignal } = {}
  if (signal !== undefined) {
    bounds.parent = signal
  }
  const results = await mapBounded(
    tasks,
    READ_CONCURRENCY,
    (task, _index, bound) => {
      if (task.kind === "comments") {
        return trustedComments(api, task.number, context.own, bound)
      }
      if (scope === undefined) {
        return Promise.resolve([])
      }
      return blockingParts(api, task.key, { scope, dependenciesState }, bound)
    },
    bounds,
  )
  const commentsByKey = new Map<string, string[]>()
  const blockersByKey = new Map<string, string[]>()
  tasks.forEach((task, index) => {
    const value = results[index] ?? []
    if (task.kind === "comments") {
      commentsByKey.set(task.key, value)
    } else {
      blockersByKey.set(task.key, value)
    }
  })
  const partReadings = new Map<string, IssueReading>(
    openKeys.map((key) => [
      key,
      { comments: commentsByKey.get(key) ?? [], blockedBy: blockersByKey.get(key) ?? [] },
    ]),
  )
  return { itemComments: commentsByKey.get(item.key) ?? [], partReadings }
}

/** `part` with what its reading found, each kept only when there is any. */
function readPart(part: WorkItemPart, reading: IssueReading): WorkItemPart {
  let read: WorkItemPart = part
  if (reading.comments.length > 0) {
    read = { ...read, comments: reading.comments }
  }
  if (reading.blockedBy.length > 0) {
    read = { ...read, blockedBy: reading.blockedBy }
  }
  return read
}

/** The issue `item` is, read for the repository its parts must lie in. */
async function itemIssue(
  api: GithubApi,
  item: WorkItem,
  signal: AbortSignal | undefined,
): Promise<RepliedIssue> {
  const number = githubKeyNumber(item.key, ISSUE_NOUN)
  const subject = `issue ${number}`
  const reply = await api.send("GET", `/issues/${number}`, undefined, signal)
  const issue = repliedIssue(reply, subject)
  if (issue === undefined) {
    throw new HttpRequestError(
      "GitHub",
      "malformed",
      `GitHub answered ${subject} without an issue rather than a pull request`,
    )
  }
  return issue
}

/** What reading a GitHub work item needs, including optional pre-listed metadata and shared cache state. */
interface GithubWorkItemRead {
  readonly item: WorkItem
  readonly ownIds: readonly string[]
  readonly knownIssue?: RepliedIssue | undefined
  readonly dependenciesState?: DependenciesState | undefined
}

/**
 * `item` read whole: a new item with the trusted comments of the item and of each open part, and the
 * open parts each open part waits for, with a part's or an item's own field left out when it has none.
 * A closed part and every other field are as they were; an item with a refusal is returned as it is.
 * @throws {HttpRequestError} When a request fails (a server that has no dependencies API excepted), a
 * listing stops at the page cap or an entry is malformed.
 */
async function readGithubWorkItem(
  api: GithubApi,
  input: GithubWorkItemRead,
  signal: AbortSignal | undefined,
): Promise<WorkItem> {
  const { item, ownIds, knownIssue, dependenciesState } = input
  if (item.refusal !== undefined) {
    return item
  }
  const own = new Set(ownIds)
  const parts = item.parts ?? []
  const openKeys = parts.filter((part) => part.open).map((part) => part.key)
  let scope: PartScope | undefined
  if (openKeys.length > 0) {
    scope = { issue: knownIssue ?? (await itemIssue(api, item, signal)), openKeys }
  }
  const { itemComments, partReadings } = await readAllUnits(
    api,
    item,
    { own, scope, dependenciesState },
    signal,
  )
  let read: WorkItem = item
  if (item.parts !== undefined) {
    read = {
      ...read,
      parts: parts.map((part) => {
        const reading = partReadings.get(part.key)
        if (!part.open || reading === undefined) {
          return part
        }
        return readPart(part, reading)
      }),
    }
  }
  if (itemComments.length > 0) {
    read = { ...read, comments: itemComments }
  }
  return read
}

function readWorkItem(
  api: GithubApi,
  item: WorkItem,
  ownIds: readonly string[],
  signal: AbortSignal | undefined,
): Promise<WorkItem> {
  return readGithubWorkItem(api, { item, ownIds }, signal)
}

export type { DependenciesState }
export {
  itemIssue,
  MAX_COMMENT_CHARACTERS,
  MAX_COMMENTS,
  READ_CONCURRENCY,
  readGithubWorkItem,
  readWorkItem,
}
