/**
 * A loopback GitLab for tests: one `Bun.serve` on 127.0.0.1 holding one project's merge requests, their
 * discussions, its issues and the project's members in memory, and serving exactly the REST API v4
 * endpoints the GitLab forge (`packages/core/src/forgeGitlab.ts`) and work source
 * (`packages/core/src/sourceGitlab.ts`) call:
 *
 * - `GET  /api/v4/projects/:path/merge_requests` (filters `state`, `source_branch`; newest first)
 * - `POST /api/v4/projects/:path/merge_requests` (409 while the source branch has an open one; a
 *   `Draft:` title makes a draft)
 * - `GET  /api/v4/projects/:path/merge_requests/:iid`
 * - `GET  /api/v4/projects/:path/merge_requests/:iid/discussions`
 * - `POST /api/v4/projects/:path/merge_requests/:iid/notes` (a note by `botUser`, in a discussion of
 *   its own)
 * - `GET  /api/v4/projects/:path/members/all/:user_id` (404 for a non-member)
 * - `GET  /api/v4/projects/:path/issues` (filters `state`, `labels` (every one), `assignee_username`
 *   and `milestone` by title; `order_by=created_at&sort=asc` oldest first, else newest first)
 * - `POST /api/v4/projects/:path/issues/:iid/notes` (a note by `botUser`)
 * - `PUT  /api/v4/projects/:path/issues/:iid` (`state_event` `close` or `reopen`)
 *
 * `:path` is the project's URL-encoded full path; any other path answers 404. A request whose
 * `PRIVATE-TOKEN` header does not hold `token` answers 401. Listings honor `per_page` up to
 * `pageSize` and `page`, with GitLab's `Link` (`rel="next"`) and `x-next-page` headers. Every request
 * is recorded in `requests`, the 401s included.
 *
 * ```ts
 * const gitlab = await fakeGitlab({ project: "group/sub/name", token: "test-token", pageSize: 2 })
 * try {
 *   const forge = gitlabForge(gitlab.connection, FAKE_GITLAB_LIMITS)
 *   const iid = gitlab.addMergeRequest({ sourceBranch: "plan/one" })
 *   gitlab.addMember({ id: 7, username: "ada", accessLevel: 30 })
 *   const thread = gitlab.addDiscussion(iid, { author: ada, body: "Rename it" }, { resolvable: true })
 *   gitlab.reply(iid, thread, { author: ada, body: "Also here", file: "src/a.ts", line: 3 })
 *   gitlab.resolve(iid, thread)
 *   gitlab.merge(iid, { squashCommit, mergeCommit })   // neither: a fast-forward merge
 * } finally {
 *   await gitlab.stop()
 * }
 * ```
 *
 * Other changes between calls: `close`, `lock`, `setHead`, `setConflicted`, `addSystemNote`,
 * `removeMember`, and `mergeRequest(iid)` for the live record. Issues are added with `addIssue`
 * (labels, assignees and a milestone title among its fields), closed with `closeIssue`, and read,
 * with the notes posted on them, through `issue(iid)`. `intercept(handler)` lets a test answer
 * requests itself (a malformed reply, a failure); a handler answering undefined leaves the request to
 * the fake, and `intercept(undefined)` removes it.
 */
import { PRIVATE_TOKEN_HEADER } from "../src/externalKeys.ts"
import type { GitlabConnection } from "../src/gitlabApi.ts"
import type { HttpLimits } from "../src/httpClient.ts"
import { issueChanges } from "./fakeGitlabIssues.ts"
import { routeFakeGitlab } from "./fakeGitlabRoutes.ts"
import {
  discussionChanges,
  type FakeGitlabOptions,
  fakeGitlabState,
  requestChanges,
} from "./fakeGitlabState.ts"
import { FAST_LIMITS, UNAUTHORIZED } from "./httpServer.ts"

/** Cap on one reply's body in the fake's tests: room for a page of merge requests or discussions. */
const FAKE_GITLAB_MAX_BYTES = 262_144

/** Limits short enough that no test waits, with room for the fake's longer replies. */
const FAKE_GITLAB_LIMITS: HttpLimits = { ...FAST_LIMITS, maxBytes: FAKE_GITLAB_MAX_BYTES }

/** One request the fake received. */
interface FakeGitlabRequest {
  readonly method: string
  /** The URL's raw path, the project's encoded path included. */
  readonly path: string
  readonly query: Readonly<Record<string, string | undefined>>
  /** The parsed JSON body, or undefined without one. */
  readonly body: unknown
  readonly headers: Headers
}

/** What a test answers a request with itself, or undefined to leave it to the fake. */
type FakeGitlabInterceptor = (request: FakeGitlabRequest) => Response | undefined

function requestOf(request: Request, text: string): FakeGitlabRequest {
  const url = new URL(request.url)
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

/** Start a loopback GitLab for `options.project`; stop it with `stop()`. */
function fakeGitlab(options: FakeGitlabOptions) {
  const gitlab = fakeGitlabState(options)
  const requests: FakeGitlabRequest[] = []
  let interceptor: FakeGitlabInterceptor | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const received = requestOf(request, await request.text())
      requests.push(received)
      if (received.headers.get(PRIVATE_TOKEN_HEADER) !== options.token) {
        return Response.json({ message: "401 Unauthorized" }, { status: UNAUTHORIZED })
      }
      return interceptor?.(received) ?? routeFakeGitlab(gitlab, received, new URL(request.url))
    },
  })
  const url = `http://127.0.0.1:${server.port}/api/v4`
  const connection: GitlabConnection = {
    apiUrl: url,
    project: options.project,
    token: options.token,
  }
  return Promise.resolve({
    /** The API root, ending in `/api/v4`. */
    url,
    /** The connection a forge under test uses. */
    connection,
    /** Every request received, in order. */
    requests,
    ...requestChanges(gitlab),
    ...discussionChanges(gitlab),
    ...issueChanges(gitlab),
    intercept: (handler: FakeGitlabInterceptor | undefined): void => {
      interceptor = handler
    },
    stop: (): Promise<void> => server.stop(true),
  })
}

type FakeGitlab = Awaited<ReturnType<typeof fakeGitlab>>

/** Run `body` against a fresh fake GitLab, and stop it afterwards. */
async function withFakeGitlab<T>(
  options: FakeGitlabOptions,
  body: (gitlab: FakeGitlab) => Promise<T>,
): Promise<T> {
  const gitlab = await fakeGitlab(options)
  try {
    return await body(gitlab)
  } finally {
    await gitlab.stop()
  }
}

export type { FakeGitlab, FakeGitlabInterceptor, FakeGitlabRequest }
export { FAKE_GITLAB_LIMITS, fakeGitlab, withFakeGitlab }
