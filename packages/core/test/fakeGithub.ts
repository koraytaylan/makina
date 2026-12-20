/**
 * A loopback GitHub for tests of the GitHub forge and work source, and of whatever drives them end to
 * end (request delivery, continuous mode). It is a small stateful service, not a list of canned replies.
 *
 * ```ts
 * const github = await fakeGithub({ repository: "octo/widgets", token: "test-token" })
 * try {
 *   const forge = githubForge(github.connection, FAST_LIMITS)
 *   github.pushBranch("feature", "abc123")
 *   const pull = await forge.openRequest({ branch: "feature", base: "main", ... })
 *   github.submitReview(pull.number, { author: { login: "ana" }, state: "CHANGES_REQUESTED", body: "..." })
 *   github.merge(pull.number, "def456")
 * } finally {
 *   await github.stop()
 * }
 * ```
 *
 * - `github.url` is the API URL (`http://127.0.0.1:<port>`) and `github.connection` a ready
 *   `GithubConnection` for it.
 * - It serves exactly the endpoints the adapters call, under `/repos/<owner>/<name>`: list, create and
 *   read pull requests; list a pull request's reviews and review comments; read what an account may do
 *   in the repository; list repository issues; read and update an issue; list and create an issue's (or pull
 *   request's) comments. Listings honor `state`, `head`, `labels`, `assignee` (a login, `*` or
 *   `none`), `since` (by update time), `direction` (`created` order only) and `per_page`/`page`, with
 *   a `Link: <...>; rel="next"` header; `pageSize` caps a page so a test exercises paging.
 * - An issue carries its `assignees` and its `milestone` (null without one), as `addIssue` sets them.
 * - An issue added with `parent` is that issue's sub-issue: `GET /issues/<n>/sub_issues` lists an
 *   issue's sub-issues, open and closed, and every issue carries its `url`, `repository_url`,
 *   `parent_issue_url` (null without a parent) and its `sub_issues_summary` counts.
 * - `GET /issues/<n>/dependencies/blocked_by` lists what `setBlockers` named, each an issue of this
 *   repository or, with a `repository`, of another; `refuseDependencies(404)` answers as a server without
 *   the API does. Comments carry their author's `association` (default `MEMBER`), as `addComment` takes it.
 * - Issues and pull requests share one number space, and the issues listing includes pull requests with
 *   their `pull_request` key, as GitHub's does.
 * - A request without `Authorization: Bearer <token>` or without a `User-Agent` is answered 401; another
 *   repository or an unknown endpoint 404. Every request that arrived is in `github.requests`.
 * - The clock stamps each event one minute after the previous one from 2026-01-01T00:00:00Z, unless the
 *   test passes `at`. People default to the `MEMBER` association; `null` is a deleted account.
 * - `GET /collaborators/<login>/permission` answers a person's `permission`, for the token's account
 *   and for whoever authored a review or a comment; 404 for any other login. It defaults to `read`,
 *   so a test names `write` or `admin` on each person whose review is to count.
 * - A line comment's update time is the time it was drafted. Whether GitHub raises it when the
 *   comment's review is submitted is not known, so the fake does not: a test that needs it raised
 *   passes `updatedAt` to `addReviewComment`.
 * - What the adapters post is authored by `viewer` (default `makina-bot`, who may write).
 * - With `bareRepository`, the branches of that bare repository (a path) are read before every
 *   request and set as a push would set them, so a run that pushes there needs no `pushBranch`.
 */

import {
  AUTHORIZATION_HEADER,
  USER_AGENT_HEADER,
  X_GITHUB_API_VERSION_HEADER,
} from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import type { GithubConnection } from "../src/githubApi.ts"
import { issueControls, pullControls, reviewControls } from "./fakeGithubControls.ts"
import type { FakeBlocker } from "./fakeGithubDependencies.ts"
import { type FakePerson, remember } from "./fakeGithubPeople.ts"
import type { PullDraft } from "./fakeGithubPulls.ts"
import { answer, notFound, type RouteContext } from "./fakeGithubRoutes.ts"
import {
  type FakeComment,
  type FakeIssue,
  type FakePullRequest,
  type FakeReviewState,
  fakeStore,
} from "./fakeGithubState.ts"
import { BAD_REQUEST, jsonReply, UNAUTHORIZED } from "./httpServer.ts"

interface FakeGithubOptions {
  /** `owner/name`. */
  readonly repository: string
  readonly token: string
  /** The largest page any listing serves; default GitHub's maximum, 100. */
  readonly pageSize?: number
  readonly viewer?: FakePerson
  /** A bare repository whose branches the fake takes as pushed before it answers each request. */
  readonly bareRepository?: string
  /** The path the API is served under, as a GitHub Enterprise Server's `/api/v3`; default none. */
  readonly apiPath?: string
  /** The REST API versions served; a request for another is refused as GitHub refuses it. Default: any. */
  readonly apiVersions?: readonly string[]
  /** An optional service refusal for a request before the repository handles it. */
  readonly refusal?: (request: FakeRequest) => Response | undefined
}

/** One request the fake received. */
interface FakeRequest {
  readonly method: string
  /** The URL's path, the repository prefix included. */
  readonly path: string
  readonly query: Readonly<Partial<Record<string, string>>>
  /** The parsed JSON body; undefined when there was none. */
  readonly body: unknown
  readonly headers: Headers
}

interface FakeGithub {
  readonly url: string
  readonly connection: GithubConnection
  readonly requests: FakeRequest[]
  /** Make `branch` exist with head `sha`, as a push would; a pull request needs its branch pushed. */
  readonly pushBranch: (branch: string, sha: string) => void
  readonly addIssue: (issue: {
    readonly title: string
    readonly body?: string | null
    readonly labels?: readonly string[]
    readonly assignees?: readonly string[]
    /** The title of the issue's milestone. */
    readonly milestone?: string
    /** The number of the issue this one is a sub-issue of. */
    readonly parent?: number
    readonly at?: string
  }) => number
  readonly issue: (number: number) => FakeIssue
  readonly closeIssue: (number: number) => void
  /** Open a pull request as a person would, outside the adapters. */
  readonly openPullRequest: (draft: PullDraft) => number
  readonly pullRequest: (number: number) => FakePullRequest
  /** Merge the pull request; without `commit` the reply names no merge commit, as github.com's does. */
  readonly merge: (number: number, commit?: string) => void
  /** Change the branch the pull request merges into, as a person does on its page. */
  readonly retarget: (number: number, base: string) => void
  readonly close: (number: number) => void
  /** Set GitHub's `mergeable`: false is a conflict, null not computed yet. */
  readonly setMergeable: (number: number, mergeable: boolean | null) => void
  /** A pending review gets no submission time. */
  readonly submitReview: (
    number: number,
    review: {
      readonly author: FakePerson | null
      readonly state: FakeReviewState
      readonly body?: string
      readonly at?: string
    },
  ) => number
  /**
   * `line: null` is an outdated comment. With `review`, the id `submitReview` answered, the comment
   * was submitted with that review, and `at` is when it was drafted. Its update time stays at `at`,
   * which is all that is certain: whether GitHub raises it when the review is submitted is not known,
   * so a test that needs it raised passes `updatedAt`.
   */
  readonly addReviewComment: (
    number: number,
    comment: {
      readonly author: FakePerson | null
      readonly body: string
      readonly path: string
      readonly line: number | null
      readonly review?: number
      readonly at?: string
      readonly updatedAt?: string
    },
  ) => number
  readonly addComment: (
    number: number,
    comment: { readonly author: FakePerson | null; readonly body: string; readonly at?: string },
  ) => number
  /** The conversation comments of an issue or pull request, oldest first. */
  readonly comments: (number: number) => readonly FakeComment[]
  /** The issues issue `number` is blocked by, as `GET /issues/<n>/dependencies/blocked_by` lists them. */
  readonly setBlockers: (number: number, blockers: readonly FakeBlocker[]) => void
  /**
   * Answer every dependencies request with `status` (404 is an older GitHub Enterprise Server that
   * has no such API); undefined serves it again.
   */
  readonly refuseDependencies: (status: number | undefined) => void
  readonly stop: () => Promise<void>
}

/** GitHub's maximum `per_page`. */
const MAX_PAGE_SIZE = 100
/** The token's account pushes the branches it delivers, so it may write. */
const DEFAULT_VIEWER: FakePerson = { login: "makina-bot", permission: "write" }

function unauthorized(): Response {
  return jsonReply({ message: "Requires authentication" }, UNAUTHORIZED)
}

/** GitHub's refusal of an API version it does not serve, in its own words. */
function unsupportedVersion(asked: string, supported: readonly string[]): Response {
  const versions = supported.map((version) => `"${version}"`).join(", ")
  const message = `The version you specified in the "X-GitHub-Api-Version" request header, "${asked}", is not a supported version. The following versions are currently supported: ${versions}.`
  return jsonReply({ message }, BAD_REQUEST)
}

async function recorded(request: Request): Promise<FakeRequest> {
  const url = new URL(request.url)
  const text = await request.text()
  let body: unknown
  if (text !== "") {
    body = JSON.parse(text)
  }
  return {
    method: request.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    body,
    headers: new Headers(request.headers),
  }
}

/** The fields of a bare repository's branch listing: the branch name and its commit. */
const BRANCH_FIELDS = ["refname:lstrip=2", "objectname"]

/** Set every branch of the bare repository at `path` as pushed, at the commit it names there. */
async function syncBareBranches(path: string, pushBranch: FakeGithub["pushBranch"]): Promise<void> {
  const listing = await gitOk(path, [
    "for-each-ref",
    `--format=${BRANCH_FIELDS.map((field) => `%(${field})`).join("%00")}`,
    "refs/heads",
  ])
  for (const line of listing.split("\n").filter((entry) => entry !== "")) {
    const [branch = "", sha = ""] = line.split("\0")
    pushBranch(branch, sha)
  }
}

/** The answer to one request: 401 without the token or a user agent, else the repository's answer. */
async function served(
  request: Request,
  options: FakeGithubOptions,
  requests: FakeRequest[],
  context: () => RouteContext,
): Promise<Response> {
  const received = await recorded(request)
  requests.push(received)
  if (options.bareRepository !== undefined) {
    await syncBareBranches(options.bareRepository, pullControls(context().store).pushBranch)
  }
  const authorized = request.headers.get(AUTHORIZATION_HEADER) === `Bearer ${options.token}`
  if (!authorized || (request.headers.get(USER_AGENT_HEADER) ?? "") === "") {
    return unauthorized()
  }
  const version = request.headers.get(X_GITHUB_API_VERSION_HEADER) ?? ""
  if (options.apiVersions !== undefined && !options.apiVersions.includes(version)) {
    return unsupportedVersion(version, options.apiVersions)
  }
  const prefix = `${options.apiPath ?? ""}/repos/${options.repository}`
  if (!received.path.startsWith(`${prefix}/`)) {
    return notFound()
  }
  const path = received.path.slice(prefix.length)
  const url = new URL(request.url)
  return (
    options.refusal?.(received) ??
    answer({ method: request.method, path, url, body: received.body }, context())
  )
}

/** Start a loopback GitHub holding one empty repository; stop it with `stop()`. */
function fakeGithub(options: FakeGithubOptions): Promise<FakeGithub> {
  const store = fakeStore()
  const requests: FakeRequest[] = []
  let context: RouteContext | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => served(request, options, requests, () => context ?? fail()),
  })
  const url = `http://127.0.0.1:${server.port}`
  const [owner = ""] = options.repository.split("/")
  const viewer = options.viewer ?? DEFAULT_VIEWER
  remember(store.people, viewer)
  context = {
    store,
    site: { origin: url, repository: options.repository },
    owner,
    pageSize: options.pageSize ?? MAX_PAGE_SIZE,
    viewer,
  }
  return Promise.resolve({
    url,
    connection: {
      apiUrl: `${url}${options.apiPath ?? ""}`,
      repository: options.repository,
      token: options.token,
    },
    requests,
    ...issueControls(store),
    ...pullControls(store),
    ...reviewControls(store),
    stop: () => server.stop(true),
  })
}

/** Run `body` against a fresh fake GitHub and stop it afterwards, whatever `body` did. */
async function withFakeGithub<T>(
  options: FakeGithubOptions,
  body: (github: FakeGithub) => Promise<T>,
): Promise<T> {
  const github = await fakeGithub(options)
  try {
    return await body(github)
  } finally {
    await github.stop()
  }
}

function fail(): never {
  throw new Error("the fake GitHub answered a request before it started")
}

export type { FakeGithub, FakeGithubOptions, FakeRequest }
export { fakeGithub, withFakeGithub }
