/**
 * What the tests of a GitHub pull request's feedback share: a fake GitHub holding one open pull
 * request, a read of its feedback and the people that read asked GitHub about.
 */
import { githubForge } from "../src/forgeGithub.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import type { FakePerson } from "./fakeGithubPeople.ts"
import { FAST_LIMITS } from "./httpServer.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
const BRANCH = "makina/plan-7"
const HEAD = "1111111111111111111111111111111111111111"
/** Fast limits with room for a page of comments in one reply. */
const LIMITS = { ...FAST_LIMITS, maxBytes: 1_048_576 }

const ADMIN: FakePerson = { login: "ana", association: "OWNER", permission: "admin" }
const WRITER: FakePerson = { login: "ben", association: "COLLABORATOR", permission: "write" }

/** Run `body` with a fake GitHub holding one open pull request, and its number. */
function withPull<T>(
  body: (github: FakeGithub, number: number) => Promise<T>,
  pageSize?: number,
): Promise<T> {
  let options: Parameters<typeof withFakeGithub>[0] = { repository: REPOSITORY, token: TOKEN }
  if (pageSize !== undefined) {
    options = { ...options, pageSize }
  }
  return withFakeGithub(options, (github) => {
    github.pushBranch(BRANCH, HEAD)
    return body(github, github.openPullRequest({ branch: BRANCH }))
  })
}

/** The feedback after `after`, read by a host that posted the notes `own` names. */
function feedbackOf(
  github: FakeGithub,
  number: number,
  after?: string,
  own: readonly string[] = [],
) {
  return githubForge(github.connection, LIMITS).feedback(number, { after, own })
}

/** The path of a permission lookup, under the repository's own. */
const LOOKUP_PATH = /\/collaborators\/(?<login>[^/]+)\/permission$/u

/** The logins whose permission the fake was asked for, in the order asked. */
function askedAbout(github: FakeGithub): string[] {
  return github.requests.flatMap((request) => LOOKUP_PATH.exec(request.path)?.groups?.login ?? [])
}

export { ADMIN, askedAbout, feedbackOf, LIMITS, REPOSITORY, TOKEN, WRITER, withPull }
