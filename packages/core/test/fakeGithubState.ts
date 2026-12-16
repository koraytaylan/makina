/**
 * The in-memory repository behind the loopback GitHub (`fakeGithub.ts`): issues and pull requests in
 * one number space, reviews, review comments and conversation comments, a clock, and each one's JSON
 * as GitHub's REST API writes it.
 */
import {
  CREATED_AT_KEY,
  HTML_URL_KEY,
  MERGE_COMMIT_SHA_KEY,
  PULL_REQUEST_KEY,
  PULL_REQUEST_REVIEW_ID_KEY,
  STATE_REASON_KEY,
  SUBMITTED_AT_KEY,
  UPDATED_AT_KEY,
} from "../src/externalKeys.ts"
import type { FakeBlocker } from "./fakeGithubDependencies.ts"
import { type FakePerson, userJson } from "./fakeGithubPeople.ts"

type FakeReviewState = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING"

interface FakeIssue {
  readonly number: number
  title: string
  body: string | null
  labels: string[]
  /** The logins the issue is assigned to. */
  assignees: string[]
  /** The title of the issue's milestone; null without one. */
  milestone: string | null
  state: "open" | "closed"
  stateReason: string | null
  /** The number of the issue this one is a sub-issue of; null for none. */
  parent: number | null
  /** Override the summary when a credential can see only part of the listing. */
  reportedSubIssues?: number
  /** Override just this issue's blocked-by response. */
  dependenciesStatus?: number | undefined
  readonly createdAt: string
  updatedAt: string
  /** Set on the issue entry of a pull request. */
  readonly pullRequest: boolean
}

interface FakePullRequest {
  readonly number: number
  title: string
  body: string
  readonly branch: string
  base: string
  head: string
  readonly draft: boolean
  state: "open" | "closed"
  merged: boolean
  /** Null for a merge GitHub names no commit of, as github.com answers every merge. */
  mergeCommit: string | null
  /** GitHub's `mergeable`: null until computed. */
  mergeable: boolean | null
  readonly createdAt: string
}

interface FakeReview {
  readonly id: number
  readonly pull: number
  readonly author: FakePerson | null
  readonly state: FakeReviewState
  readonly body: string
  /** Undefined for a pending review. */
  readonly submittedAt: string | undefined
}

interface FakeReviewComment {
  readonly id: number
  readonly pull: number
  readonly author: FakePerson | null
  readonly body: string
  readonly path: string
  /** Null for an outdated comment. */
  readonly line: number | null
  /** The id of the review the comment was submitted with; null for none. */
  readonly review: number | null
  readonly createdAt: string
  readonly updatedAt: string
}

interface FakeComment {
  readonly id: number
  /** The issue or pull request number. */
  readonly issue: number
  readonly author: FakePerson | null
  readonly body: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** The first time the clock gives: 2026-01-01T00:00:00Z. */
const CLOCK_START_MS = Date.parse("2026-01-01T00:00:00Z")
/** Each event the clock stamps is this much later than the previous one. */
const CLOCK_STEP_MS = 60_000
/** The milliseconds `toISOString` writes, which GitHub's times leave out. */
const MILLISECONDS = /\.\d{3}Z$/u

/** Everything the fake repository holds, mutable by the fake's handlers and its test API. */
interface FakeStore {
  readonly issues: Map<number, FakeIssue>
  readonly pulls: Map<number, FakePullRequest>
  readonly reviews: FakeReview[]
  readonly reviewComments: FakeReviewComment[]
  readonly comments: FakeComment[]
  /** The issues each issue is blocked by, by the blocked issue's number. */
  readonly blockers: Map<number, readonly FakeBlocker[]>
  /** The status the dependencies API answers every request with; undefined serves it, as a current server does. */
  dependenciesStatus: number | undefined
  /** The accounts the repository knows, by login: the token's own and whoever authored anything. */
  readonly people: Map<string, FakePerson>
  /** Branch name to head commit, for the branches the repository has. */
  readonly branches: Map<string, string>
  /** The next issue or pull request number. */
  nextNumber: number
  /** The next review or comment id. */
  nextId: number
  /** Events stamped so far. */
  ticks: number
}

function fakeStore(): FakeStore {
  return {
    issues: new Map(),
    pulls: new Map(),
    reviews: [],
    reviewComments: [],
    comments: [],
    blockers: new Map(),
    dependenciesStatus: undefined,
    people: new Map(),
    branches: new Map(),
    nextNumber: 1,
    nextId: 1,
    ticks: 0,
  }
}

/** `at` when given, else the clock's next time, one step after the previous. */
function stamp(store: FakeStore, at?: string): string {
  if (at !== undefined) {
    return at
  }
  const time = new Date(CLOCK_START_MS + store.ticks * CLOCK_STEP_MS).toISOString()
  store.ticks += 1
  return time.replace(MILLISECONDS, () => "Z")
}

function takeNumber(store: FakeStore): number {
  const number = store.nextNumber
  store.nextNumber += 1
  return number
}

function takeId(store: FakeStore): number {
  const id = store.nextId
  store.nextId += 1
  return id
}

/** The web address of an issue or pull request on the fake's site. */
interface WebSite {
  readonly origin: string
  readonly repository: string
}

function milestoneJson(title: string | null): Record<string, unknown> | null {
  if (title === null) {
    return null
  }
  return { title, state: "open" }
}

function issueJson(issue: FakeIssue, site: WebSite): Record<string, unknown> {
  let json: Record<string, unknown> = {
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    [STATE_REASON_KEY]: issue.stateReason,
    labels: issue.labels.map((name) => ({ name })),
    assignees: issue.assignees.map((login) => ({ login })),
    milestone: milestoneJson(issue.milestone),
    [HTML_URL_KEY]: `${site.origin}/${site.repository}/issues/${issue.number}`,
    [CREATED_AT_KEY]: issue.createdAt,
    [UPDATED_AT_KEY]: issue.updatedAt,
  }
  if (issue.pullRequest) {
    json = { ...json, [PULL_REQUEST_KEY]: { url: `${site.origin}/pulls/${issue.number}` } }
  }
  return json
}

/** A pull request as the listing writes it, without its merge fields. */
function listedPullJson(pull: FakePullRequest, site: WebSite): Record<string, unknown> {
  const [owner] = site.repository.split("/")
  return {
    number: pull.number,
    title: pull.title,
    body: pull.body,
    state: pull.state,
    draft: pull.draft,
    head: { ref: pull.branch, sha: pull.head, label: `${owner}:${pull.branch}` },
    base: { ref: pull.base },
    [HTML_URL_KEY]: `${site.origin}/${site.repository}/pull/${pull.number}`,
    [CREATED_AT_KEY]: pull.createdAt,
  }
}

function pullJson(pull: FakePullRequest, site: WebSite): Record<string, unknown> {
  return {
    ...listedPullJson(pull, site),
    merged: pull.merged,
    mergeable: pull.mergeable,
    // github.com no longer answers this under the API version the client asks for (a live check
    // found it); the fake keeps it for the adapter's reading of a reply that names it.
    [MERGE_COMMIT_SHA_KEY]: pull.mergeCommit,
  }
}

function reviewJson(review: FakeReview): Record<string, unknown> {
  let json: Record<string, unknown> = {
    id: review.id,
    ...userJson(review.author),
    body: review.body,
    state: review.state,
  }
  if (review.submittedAt !== undefined) {
    json = { ...json, [SUBMITTED_AT_KEY]: review.submittedAt }
  }
  return json
}

function reviewCommentJson(comment: FakeReviewComment): Record<string, unknown> {
  return {
    id: comment.id,
    ...userJson(comment.author),
    body: comment.body,
    path: comment.path,
    line: comment.line,
    [PULL_REQUEST_REVIEW_ID_KEY]: comment.review,
    [CREATED_AT_KEY]: comment.createdAt,
    [UPDATED_AT_KEY]: comment.updatedAt,
  }
}

function commentJson(comment: FakeComment): Record<string, unknown> {
  return {
    id: comment.id,
    ...userJson(comment.author),
    body: comment.body,
    [CREATED_AT_KEY]: comment.createdAt,
    [UPDATED_AT_KEY]: comment.updatedAt,
  }
}

/** Stable number assignment for every milestone title in `store`. */
function milestoneTable(store: FakeStore): Map<string, number> {
  const numbers = new Map<string, number>()
  const sorted = [...store.issues.values()].sort((left, right) => left.number - right.number)
  for (const issue of sorted) {
    if (issue.milestone !== null && !numbers.has(issue.milestone)) {
      numbers.set(issue.milestone, numbers.size + 1)
    }
  }
  return numbers
}

export type {
  FakeComment,
  FakeIssue,
  FakePullRequest,
  FakeReview,
  FakeReviewComment,
  FakeReviewState,
  FakeStore,
  WebSite,
}
export {
  commentJson,
  fakeStore,
  issueJson,
  listedPullJson,
  milestoneTable,
  pullJson,
  reviewCommentJson,
  reviewJson,
  stamp,
  takeId,
  takeNumber,
}
