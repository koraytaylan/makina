/** The fixtures the GitHub source's read tests share: a loopback GitHub, its source and what a read is compared with. */

import { errorMessage } from "../src/errorMessage.ts"
import { HTML_URL_KEY, REPOSITORY_URL_KEY } from "../src/externalKeys.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { githubSource } from "../src/sourceGithub.ts"
import type { WorkItem, WorkSource } from "../src/workSource.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import type { FakePerson } from "./fakeGithubPeople.ts"
import { FAST_LIMITS, rejectionOf } from "./httpServer.ts"
import { required } from "./required.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
const LABEL = "makina"
/** A page small enough that the comments span pages. */
const SMALL_PAGE = 3
/** Fast limits with room for a page of comments in one reply. */
const LIMITS = { ...FAST_LIMITS, maxBytes: 1_048_576 }

function withGithub<T>(
  body: (github: FakeGithub) => Promise<T>,
  pageSize = SMALL_PAGE,
): Promise<T> {
  return withFakeGithub({ repository: REPOSITORY, token: TOKEN, pageSize }, body)
}

function sourceOf(github: FakeGithub): WorkSource {
  return githubSource(github.connection, { labels: [LABEL] }, LIMITS)
}

/** The source's `read`, which the GitHub source always has. */
async function readOf(
  source: WorkSource,
  item: WorkItem,
  own: readonly string[] = [],
  signal?: AbortSignal,
): Promise<WorkItem> {
  const read = required(source.read, "the GitHub source's read")
  return await read(item, own, signal)
}

/** The one item the source admits. */
async function onlyItem(source: WorkSource): Promise<WorkItem> {
  const [item] = await source.items()
  return required(item, "the admitted item")
}

/** An item with `partCount` open sub-issues, as numbers. */
function itemWithParts(github: FakeGithub, partCount: number) {
  const parent = github.addIssue({ title: "Parent", labels: [LABEL] })
  const parts = Array.from({ length: partCount }, (_unused, index) =>
    github.addIssue({ title: `Part ${index}`, labels: [LABEL], parent }),
  )
  return { parent, parts }
}

/** An account GitHub relates to the repository as `association`. */
function person(login: string, association: NonNullable<FakePerson["association"]>): FakePerson {
  return { login, association }
}

/** A comment by `author` on `issue`; its id. */
function say(github: FakeGithub, issue: number, author: FakePerson, body: string): number {
  return github.addComment(issue, { author, body })
}

/** The paths of the requests the fake received, without the repository's prefix. */
function requestPaths(github: FakeGithub): string[] {
  return github.requests.map((request) => request.path.replace(`/repos/${REPOSITORY}`, ""))
}

async function failureOf(promise: Promise<unknown>): Promise<string> {
  const error = await rejectionOf(promise, "the read")
  if (!(error instanceof HttpRequestError)) {
    return `not an HttpRequestError: ${errorMessage(error)}`
  }
  return `${error.kind}: ${error.message}`
}

/** An issue reply of the repository the read compares blockers with, named by its number. */
function issueReply(number: number): Record<string, unknown> {
  const repository = `https://api.github.example.test/repos/${REPOSITORY}`
  return {
    number,
    title: `Issue ${number}`,
    body: "",
    state: "open",
    [HTML_URL_KEY]: `https://github.example.test/issues/${number}`,
    labels: [],
    assignees: [],
    milestone: null,
    url: `${repository}/issues/${number}`,
    [REPOSITORY_URL_KEY]: repository,
  }
}

export {
  failureOf,
  issueReply,
  itemWithParts,
  LABEL,
  LIMITS,
  onlyItem,
  person,
  REPOSITORY,
  readOf,
  requestPaths,
  say,
  sourceOf,
  TOKEN,
  withGithub,
}
