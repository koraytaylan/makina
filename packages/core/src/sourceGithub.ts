/**
 * The GitHub work source: a repository's open issues that its issue filter selects, each with its
 * sub-issues as its parts.
 */
import { STATE_REASON_KEY } from "./externalKeys.ts"
import {
  type GithubApi,
  type GithubConnection,
  githubApi,
  githubKeyNumber,
  replyInteger,
  replyRecord,
  replyString,
  truncatedListing,
} from "./githubApi.ts"
import { MAX_GITHUB_LISTING_ITEMS } from "./githubListingCache.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { type HttpLimits, MAX_SERVICE_PAGES } from "./httpClient.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { mapBounded } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import { issueSelected, labelQuery, queryableFilter } from "./sourceFilter.ts"
import { type RepliedIssue, repliedIssue } from "./sourceGithubIssue.ts"
import {
  itemWithParts,
  listedItem,
  namedSelection,
  parentSelected,
  sameRepositoryParent,
  withoutSelectedSubIssues,
} from "./sourceGithubParts.ts"
import { READ_CONCURRENCY, readDependencies, readWorkItem } from "./sourceGithubRead.ts"
import type { IssueFilter } from "./types.ts"
import {
  trackerTarget,
  type WorkItem,
  type WorkItemsOptions,
  type WorkSource,
} from "./workSource.ts"

/** What a work item key names on GitHub. */
const ISSUE_NOUN = "issue"
/** How every failure names the listing. */
const LISTING = "the open issues the source's filter selects"

type MilestoneResolution =
  | { readonly kind: "found"; readonly number: number }
  | { readonly kind: "missing" }
  | { readonly kind: "truncated" }

/** TTL for cached GitHub milestone title -> number resolutions across source polls. */
const MILESTONE_CACHE_TTL_MS = 60_000

interface MilestoneCacheEntry {
  readonly number: number
  readonly cachedAt: number
}

function milestoneCacheFor(connection: GithubConnection): Map<string, MilestoneCacheEntry> {
  const registry = reloadSafeRegistry<Map<string, Map<string, MilestoneCacheEntry>>>(
    "githubMilestones",
    () => new Map(),
  )
  const key = `${connection.apiUrl}\0${connection.repository}`
  let cache = registry.get(key)
  if (cache === undefined) {
    cache = new Map()
    registry.set(key, cache)
  }
  return cache
}

/**
 * Resolves a milestone title to its repository number via `GET /milestones?state=all`, caching
 * resolved milestone numbers across source reads until {@link MILESTONE_CACHE_TTL_MS} expires.
 */
async function resolveMilestone(
  api: GithubApi,
  title: string,
  cache: Map<string, MilestoneCacheEntry>,
  signal: AbortSignal | undefined,
): Promise<MilestoneResolution> {
  const now = Date.now()
  const cached = cache.get(title)
  if (cached !== undefined && now - cached.cachedAt < MILESTONE_CACHE_TTL_MS) {
    return { kind: "found", number: cached.number }
  }
  const subject = "the milestones of the repository"
  const listed = await api.list("/milestones", { state: "all" }, subject, signal)
  const fetchedAt = Date.now()
  for (const entry of listed.items) {
    const record = replyRecord(entry, subject, "a milestone")
    const entryTitle = replyString(record, "title", subject, "a milestone title")
    const number = replyInteger(record, "number", subject, "a milestone number")
    cache.set(entryTitle, { number, cachedAt: fetchedAt })
  }
  const resolved = cache.get(title)
  if (resolved !== undefined) {
    return { kind: "found", number: resolved.number }
  }
  if (listed.truncated) {
    return { kind: "truncated" }
  }
  return { kind: "missing" }
}

/** A partial list cannot establish that an omitted same-repository parent is ineligible. */
async function checkOmittedParents(
  api: GithubApi,
  filter: IssueFilter,
  candidates: readonly RepliedIssue[],
  { listed, signal }: { listed: readonly RepliedIssue[]; signal: AbortSignal | undefined },
): Promise<RepliedIssue[]> {
  const addresses = new Set(listed.flatMap((issue) => issue.address ?? []))
  const missing = new Map(
    candidates.flatMap((issue) => {
      const parent = sameRepositoryParent(issue)
      if (parent === undefined || addresses.has(parent.address)) {
        return []
      }
      return [[parent.address, parent] as const]
    }),
  )
  if (missing.size > MAX_GITHUB_LISTING_ITEMS) {
    throw new HttpRequestError(
      "GitHub",
      "malformed",
      `GitHub listed more than ${MAX_GITHUB_LISTING_ITEMS} distinct missing parents of selected issues, so their eligibility cannot be checked`,
    )
  }
  const selected = await mapBounded(
    [...missing.values()],
    READ_CONCURRENCY,
    async (parent, _index, bound) =>
      [parent.address, await parentSelected(api, filter, parent, bound)] as const,
    { ...(signal !== undefined && { parent: signal }) },
  )
  const selectedParents = new Map(selected)
  return candidates.filter(
    (issue) => issue.parent === undefined || selectedParents.get(issue.parent) !== true,
  )
}

/**
 * The open issues `filter` selects, oldest first, within the client's page cap. GitHub is asked for
 * the labels, the assignee and the resolved milestone number; every condition is checked again on
 * each issue it returns. A selected parent's sub-issues are its parts, even when the listing's
 * page cap omits the parent or it appeared in an earlier pass.
 * @throws {HttpRequestError} When the listing stops at the page cap and the filter holds a title, or
 * a milestone could not be resolved because the milestones listing hit the page cap, or a missing
 * parent's selection cannot be checked.
 */
async function listedSelection(
  api: GithubApi,
  filter: IssueFilter,
  signal: AbortSignal | undefined,
  {
    milestones,
    scan,
  }: WorkItemsOptions & { readonly milestones: Map<string, MilestoneCacheEntry> },
): Promise<readonly RepliedIssue[]> {
  const query: Record<string, string> = {
    state: "open",
    ...labelQuery(filter),
    sort: "created",
    direction: "asc",
  }
  let milestoneResolution: MilestoneResolution | undefined
  if (filter.milestone !== undefined) {
    milestoneResolution = await resolveMilestone(api, filter.milestone, milestones, signal)
    if (milestoneResolution.kind === "missing") {
      return []
    }
    if (milestoneResolution.kind === "found") {
      query.milestone = String(milestoneResolution.number)
    }
  }
  if (filter.assignee !== undefined) {
    query.assignee = filter.assignee
  }
  const firstPage = scan?.firstPage ?? 1
  if (firstPage > 1) {
    query.page = String(firstPage)
  }
  const { items, truncated } = await api.list("/issues", query, LISTING, signal)
  const partial = truncated || firstPage > 1
  if (partial && (filter.title !== undefined || milestoneResolution?.kind === "truncated")) {
    throw truncatedListing(LISTING)
  }
  const listed = items.flatMap((value) => repliedIssue(value, LISTING) ?? [])
  const candidates = withoutSelectedSubIssues(
    listed.filter((issue) => issueSelected(filter, issue.facts)),
    listed,
  )
  if (!partial) {
    return candidates
  }
  if (truncated && scan !== undefined) {
    scan.nextPage = firstPage + MAX_SERVICE_PAGES
  }
  return await checkOmittedParents(api, filter, candidates, { listed, signal })
}

/** Both selection paths retain issue metadata so only a taken item needs hydration. */
async function selectedIssues(
  api: GithubApi,
  filter: IssueFilter,
  signal: AbortSignal | undefined,
  options: WorkItemsOptions & {
    readonly listedIssues: WeakMap<WorkItem, RepliedIssue>
    readonly milestones: Map<string, MilestoneCacheEntry>
  },
): Promise<readonly WorkItem[]> {
  const { listedIssues } = options
  let topLevel: readonly RepliedIssue[]
  if (options.only === undefined) {
    topLevel = await listedSelection(api, filter, signal, options)
  } else {
    const issue = await namedSelection(api, filter, signal, options.only)
    if (issue === undefined) {
      return []
    }
    topLevel = [issue]
  }
  if (options.includeParts === false) {
    return topLevel.map((issue) => listedItem(issue, listedIssues))
  }
  const bounds: { parent?: AbortSignal } = {}
  if (signal !== undefined) {
    bounds.parent = signal
  }
  const items = await mapBounded(
    topLevel,
    READ_CONCURRENCY,
    (issue, _index, bound) => itemWithParts(api, issue, { filter, listedIssues }, bound),
    bounds,
  )
  return items.filter((item) => item !== undefined)
}

/** The id of the comment GitHub's reply to a post describes, as text; undefined when the reply names none. */
function postedCommentId(reply: unknown): string | undefined {
  if (isPlainRecord(reply) && isPositiveSafeInteger(reply.id)) {
    return String(reply.id)
  }
  return undefined
}

/**
 * The work source of the GitHub repository `connection` names, admitting the open issues `settings`
 * selects. Refused when the repository is not `owner/name` or the filter cannot be asked for.
 */
function githubSource(
  connection: GithubConnection,
  settings: IssueFilter,
  limits?: HttpLimits,
): WorkSource {
  const api = githubApi(connection, limits)
  const filter = queryableFilter(settings, "GitHub")
  const listedIssues = new WeakMap<WorkItem, RepliedIssue>()
  const milestones = milestoneCacheFor(connection)
  const prepared = new WeakSet<WorkItem>()
  return {
    target: trackerTarget("github", connection.apiUrl, connection.repository),
    scanKey: sha256Hex(
      JSON.stringify([filter.labels, filter.assignee, filter.milestone, filter.title]),
    ),
    name: "GitHub",
    items: (signal, options) =>
      selectedIssues(api, filter, signal, { ...options, listedIssues, milestones }),
    withParts: async (item, signal) => {
      const issue = listedIssues.get(item) ?? (await namedSelection(api, filter, signal, item.key))
      if (issue === undefined) {
        return
      }
      return await itemWithParts(api, issue, { filter, listedIssues }, signal)
    },
    withDependencies: async (item, signal, knownCycle) => {
      const checked = await readDependencies(
        api,
        item,
        { knownIssue: listedIssues.get(item), knownCycle },
        signal,
      )
      prepared.add(checked)
      return checked
    },
    read: async (item, own, signal) => {
      let checked = item
      if (!prepared.delete(item)) {
        checked = await readDependencies(api, item, { knownIssue: listedIssues.get(item) }, signal)
      }
      return await readWorkItem(api, checked, own, signal)
    },
    comment: async (item, text, signal) => {
      const number = githubKeyNumber(item.key, ISSUE_NOUN)
      const reply = await api.send("POST", `/issues/${number}/comments`, { body: text }, signal)
      return postedCommentId(reply)
    },
    mark: async (item, mark, signal) => {
      const number = githubKeyNumber(item.key, ISSUE_NOUN)
      if (mark === "done") {
        const closed = { state: "closed", [STATE_REASON_KEY]: "completed" }
        await api.send("PATCH", `/issues/${number}`, closed, signal)
      }
    },
  }
}

export { githubSource }
