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
import { issueReply, type RepliedIssue, repliedIssue } from "./sourceGithubIssue.ts"
import { inRepositoryOf } from "./sourceGithubParts.ts"
import { ItemRetrievalError, type WorkItem } from "./workSource.ts"

/** Requests in flight at once while an item is read. */
const READ_CONCURRENCY = 4
/** Cap on one comment's text, in UTF-16 code units. */
const MAX_COMMENT_CHARACTERS = 4000
/** Cap on the comments kept for one issue; the newest are kept and older ones dropped. */
const MAX_COMMENTS = 30
/** The status of a resource that is gone for good. */
const GONE_STATUS = 410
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

function unavailableListing(error: unknown): error is HttpRequestError {
  return (
    error instanceof HttpRequestError &&
    error.kind === "status" &&
    (error.status === NOT_FOUND_STATUS || error.status === GONE_STATUS)
  )
}

/**
 * The trusted comments of issue `number`, oldest first, each bounded, at most the newest
 * {@link MAX_COMMENTS}: those a person the repository's owners chose wrote, that `own` does not name
 * and that say something.
 * @throws {ItemRetrievalError} When GitHub cannot find this issue's comments.
 * @throws {HttpRequestError} When the listing fails otherwise, stops at the page cap or holds a malformed entry.
 */
async function trustedComments(
  api: GithubApi,
  number: number,
  own: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<string[]> {
  const subject = `the comments of issue ${number}`
  let listed: GithubListing
  try {
    listed = await api.list(`/issues/${number}/comments`, {}, subject, signal)
  } catch (error) {
    if (unavailableListing(error)) {
      throw new ItemRetrievalError(error.service, error.message, { cause: error })
    }
    throw error
  }
  if (listed.truncated) {
    throw truncatedListing(subject)
  }
  return listed.items
    .map((value) => repliedComment(value, subject))
    .filter((comment) => comment.trusted && !own.has(comment.id) && comment.body.trim() !== "")
    .slice(-MAX_COMMENTS)
    .map((comment) => excerpt(comment.body, MAX_COMMENT_CHARACTERS))
}

/**
 * The keys of the open parts of `scope` that issue `key` waits for, in the parts' order: another
 * open part that lies in the item's repository. Undefined means the listing was unavailable,
 * distinct from a successful listing of no blockers.
 * @throws {HttpRequestError} When the listing fails any other way, stops at the page cap or holds a
 * malformed issue.
 */
async function blockingParts(
  api: GithubApi,
  key: string,
  scope: PartScope,
  signal: AbortSignal,
): Promise<string[] | undefined> {
  const subject = `the issues blocking issue ${key}`
  let listed: GithubListing
  try {
    listed = await api.list(`/issues/${key}/dependencies/blocked_by`, {}, subject, signal)
  } catch (error) {
    if (unavailableListing(error)) {
      return undefined
    }
    throw error
  }
  if (listed.truncated) {
    throw truncatedListing(subject)
  }
  const blockers = new Set(
    listed.items.flatMap((value) => {
      const blocker = repliedIssue(value, subject)
      if (blocker === undefined || !inRepositoryOf(scope.issue, blocker)) {
        return []
      }
      return [blocker.key]
    }),
  )
  return scope.openKeys.filter((other) => other !== key && blockers.has(other))
}

/** The issue `item` is, read for the repository its parts must lie in. */
async function itemIssue(
  api: GithubApi,
  item: WorkItem,
  signal: AbortSignal | undefined,
): Promise<RepliedIssue> {
  const reply = await issueReply(api, item.key, signal)
  const subject = `issue ${item.key}`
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

/** Only uniform absence across this item's open parts means a server without the API. */
async function readDependencies(
  api: GithubApi,
  item: WorkItem,
  {
    knownIssue,
    knownCycle,
  }: { readonly knownIssue: RepliedIssue | undefined; readonly knownCycle?: boolean },
  signal: AbortSignal | undefined,
): Promise<WorkItem> {
  const parts = item.parts ?? []
  const openKeys = parts.filter((part) => part.open).map((part) => part.key)
  if (item.refusal !== undefined || openKeys.length === 0) {
    return item
  }
  const scope = { issue: knownIssue ?? (await itemIssue(api, item, signal)), openKeys }
  const results = await mapBounded(
    openKeys,
    READ_CONCURRENCY,
    (key, _index, bound) => blockingParts(api, key, scope, bound),
    { ...(signal !== undefined && { parent: signal }) },
  )
  const missing = results.indexOf(undefined)
  if (missing >= 0 && results.some((keys) => keys !== undefined)) {
    throw new ItemRetrievalError(
      "GitHub",
      `GitHub listed dependencies for only some open sub-issues of issue #${item.key}. The blockers of #${openKeys[missing]} could not be checked.`,
    )
  }
  if (knownCycle && missing >= 0) {
    throw new ItemRetrievalError(
      "GitHub",
      `GitHub could not verify the dependency cycle of issue #${item.key} because the dependencies API is unavailable.`,
    )
  }
  const blockers = new Map(openKeys.map((key, index) => [key, results[index]]))
  return {
    ...item,
    parts: parts.map((part) => {
      if (!part.open) {
        return part
      }
      const { blockedBy: _old, ...current } = part
      const blockedBy = blockers.get(part.key)
      if (blockedBy?.length) {
        return { ...current, blockedBy }
      }
      return current
    }),
  }
}

/** Complete an item whose blockers have been checked with trusted comments, only at claim time. */
async function readWorkItem(
  api: GithubApi,
  item: WorkItem,
  ownIds: readonly string[],
  signal: AbortSignal | undefined,
): Promise<WorkItem> {
  if (item.refusal !== undefined) {
    return item
  }
  const own = new Set(ownIds)
  const units = [item, ...(item.parts ?? []).filter((part) => part.open)]
  const comments = new Map(
    await mapBounded(
      units,
      READ_CONCURRENCY,
      async ({ key }, _index, bound) =>
        [key, await trustedComments(api, githubKeyNumber(key, ISSUE_NOUN), own, bound)] as const,
      { ...(signal !== undefined && { parent: signal }) },
    ),
  )
  const withComments = <T extends { readonly key: string }>(unit: T): T => {
    const found = comments.get(unit.key)
    if (found?.length) {
      return { ...unit, comments: found }
    }
    return unit
  }
  if (item.parts === undefined) {
    return withComments(item)
  }
  return {
    ...withComments(item),
    parts: item.parts.map(withComments),
  }
}

export {
  GONE_STATUS,
  MAX_COMMENT_CHARACTERS,
  MAX_COMMENTS,
  READ_CONCURRENCY,
  readDependencies,
  readWorkItem,
}
