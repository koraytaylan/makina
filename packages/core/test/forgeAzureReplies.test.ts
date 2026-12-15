import { expect, test } from "bun:test"
import { azureForge } from "../src/forgeAzure.ts"
import { mapSequentially } from "../src/sequential.ts"
import { FAKE_AZURE_LIMITS, type FakeAzureRepos, withFakeAzureRepos } from "./fakeAzureRepos.ts"
import { pullRequestJson } from "./fakeAzureReposRecords.ts"
import { fakeCommit } from "./fakeAzureReposState.ts"
import { jsonReply, rejectionOf } from "./httpServer.ts"

const PROJECT = "My Project"
const REPOSITORY = "name"
const TOKEN = "test-token"
const ADA = { uniqueName: "ada@example.test" }
const AT = "2026-03-01T11:00:00.000Z"
/** Seeds of the commits the new request's branch is at. */
const OTHER_TIP = 502

type Forge = ReturnType<typeof azureForge>
type Json = Record<string, unknown>

function withForge(body: (azure: FakeAzureRepos, forge: Forge) => Promise<void>) {
  const options = { project: PROJECT, repository: REPOSITORY, token: TOKEN }
  return withFakeAzureRepos(options, (azure) => {
    azure.addPullRequest({ sourceBranch: "plan/one" })
    return body(azure, azureForge(azure.connection, [ADA.uniqueName], FAKE_AZURE_LIMITS))
  })
}

/** The failure message of each case's call, made one after another while `matches` requests answer its body. */
async function failures(
  azure: FakeAzureRepos,
  cases: readonly (readonly [unknown, () => Promise<unknown>])[],
  matches: (path: string, method: string) => boolean,
): Promise<string[]> {
  const messages = await mapSequentially(cases, async ([body, call]) => {
    azure.intercept((request) => {
      if (matches(request.path, request.method)) {
        return jsonReply(body)
      }
    })
    return String(await rejectionOf(call(), "call"))
  })
  // A read that fails closed changed nothing: the fake saw no request but a GET.
  if (!azure.requests.every((request) => request.method === "GET")) {
    throw new Error("a read that failed closed sent a request that changes the service")
  }
  return messages
}

test("a pull request reply missing or mistyping a field fails naming the request and the field", async () => {
  await withForge(async (azure, forge) => {
    const valid = pullRequestJson(azure.pullRequest(1))
    const read = () => forge.readRequest(1)
    const cases = [
      [[], read],
      [{ ...valid, pullRequestId: "1" }, read],
      [{ ...valid, status: "notSet" }, read],
      [{ ...valid, status: "all" }, read],
      [{ ...valid, status: undefined }, read],
      [{ ...valid, lastMergeSourceCommit: { commitId: "HEAD" } }, read],
      [{ ...valid, lastMergeSourceCommit: "abc" }, read],
      [{ ...valid, targetRefName: undefined }, read],
      [{ ...valid, targetRefName: "main" }, read],
      [{ ...valid, mergeStatus: false }, read],
      [{ ...valid, mergeStatus: null }, read],
      [{ ...valid, status: "completed", lastMergeCommit: { commitId: true } }, read],
      [{ ...valid, status: "completed", lastMergeCommit: {} }, read],
      [{ ...valid, pullRequestId: 2 }, read],
      [{ ...valid, lastMergeSourceCommit: undefined, sourceRefName: undefined }, read],
      [{ ...valid, lastMergeSourceCommit: undefined, sourceRefName: "plan/one" }, read],
    ] as const
    const matches = (path: string) => path.endsWith("/pullrequests/1")
    expect(await failures(azure, cases, matches)).toEqual(
      [
        "with something other than a pull request",
        "without a pull request number (pullRequestId)",
        "without a known status",
        "without a known status",
        "without a known status",
        "with a source commit that is not a commit id",
        "with a source commit that is not a commit id",
        "without a target branch (targetRefName)",
        "without a target branch (targetRefName)",
        "with a merge status that is not text",
        "with a merge status that is not text",
        "with a merge commit that is not a commit id",
        "with a merge commit that is not a commit id",
        "with the pull request 2",
        "without a head commit or a source branch to read it from",
        "without a head commit or a source branch to read it from",
      ].map((missing) => `Error: Azure DevOps answered the pull request 1 ${missing}`),
    )
  })
})

test("a malformed listing fails naming what Azure DevOps answered", async () => {
  await withForge(async (azure, forge) => {
    const valid = pullRequestJson(azure.pullRequest(1))
    const find = () => forge.findRequest("plan/one")
    const listed = (entries: unknown) => ({ count: 1, value: entries })
    const cases = [
      [{ items: [] }, find],
      [listed(["x"]), find],
      [listed([{ ...valid, lastMergeSourceCommit: { commitId: true } }]), find],
      [listed([{ ...valid, status: "bogus" }]), find],
    ] as const
    const listing = (path: string, method: string) =>
      path.endsWith("/pullrequests") && method === "GET"
    expect(await failures(azure, cases, listing)).toEqual(
      [
        "with a page that is not a list",
        "with something other than a pull request",
        "with a source commit that is not a commit id",
        "without a known status",
      ].map(
        (missing) =>
          `Error: Azure DevOps answered the active pull requests of the branch plan/one ${missing}`,
      ),
    )
  })
})

test("a malformed new pull request fails naming what Azure DevOps answered", async () => {
  await withForge(async (azure, forge) => {
    const valid = pullRequestJson(azure.pullRequest(1))
    azure.setBranch("plan/two", fakeCommit(OTHER_TIP))
    const draft = { branch: "plan/two", base: "main", title: "Two", body: "", draft: false }
    const open = () => forge.openRequest(draft)
    const cases = [
      [{ ...valid, pullRequestId: undefined }, open],
      [{ ...valid, mergeStatus: false }, open],
    ] as const
    const creation = (path: string, method: string) =>
      path.endsWith("/pullrequests") && method === "POST"
    const messages = await mapSequentially(cases, async ([body, call]) => {
      azure.intercept((request) => {
        if (creation(request.path, request.method)) {
          return jsonReply(body)
        }
      })
      return String(await rejectionOf(call(), "call"))
    })
    expect(messages).toEqual([
      "Error: Azure DevOps answered the new pull request of the branch plan/two without a pull request number (pullRequestId)",
      "Error: Azure DevOps answered the new pull request of the branch plan/two with a merge status that is not text",
    ])
  })
})

/** A comment and the threads reply that holds it, each changed as a case says. */
const COMMENT: Json = {
  id: 1,
  parentCommentId: 0,
  author: ADA,
  content: "Rename it",
  publishedDate: AT,
  commentType: "text",
}

function threads(thread: Json, changed: Json = {}) {
  return { value: [{ id: 3, status: "active", comments: [{ ...COMMENT, ...changed }], ...thread }] }
}

const THREADS = "Azure DevOps answered the threads of the pull request 1"

test("a malformed thread fails naming the pull request's threads and the field", async () => {
  await withForge(async (azure, forge) => {
    const read = () => forge.feedback(1, { after: undefined, own: [] })
    const cases = [
      [{ items: [] }, read],
      [{ value: ["x"] }, read],
      [threads({ comments: undefined }), read],
      [threads({ id: "3" }), read],
      [threads({ status: false }), read],
      [threads({ isDeleted: "yes" }), read],
      [threads({ threadContext: "src/a.ts" }), read],
      [threads({ threadContext: { filePath: "" } }), read],
      [threads({ threadContext: { filePath: false } }), read],
      [threads({ threadContext: { filePath: "/src/a.ts", rightFileStart: { line: -1 } } }), read],
      [threads({ threadContext: { filePath: "/src/a.ts", rightFileStart: "3" } }), read],
    ] as const
    const matches = (path: string) => path.endsWith("/threads")
    expect(await failures(azure, cases, matches)).toEqual(
      [
        "with a page that is not a list",
        "with a thread without its comments",
        "with a thread without its comments",
        "with a thread without its id",
        "with the thread 3 whose status is not text",
        "with the thread 3 whose deleted flag is not true or false",
        "with a thread context that is not an object",
        "with a thread context without its file",
        "with a thread context without its file",
        "with a thread context whose line is not a line number",
        "with a thread context whose line is not a line number",
      ].map((missing) => `Error: ${THREADS} ${missing}`),
    )
  })
})

test("a malformed comment fails naming the pull request's threads and the field", async () => {
  await withForge(async (azure, forge) => {
    const read = () => forge.feedback(1, { after: undefined, own: [] })
    const cases = [
      [threads({}, { commentType: undefined }), read],
      [threads({ comments: ["x"] }), read],
      [threads({}, { isDeleted: "no" }), read],
      [threads({}, { id: "1" }), read],
      [threads({}, { author: undefined }), read],
      [threads({}, { author: { uniqueName: 123 } }), read],
      [threads({}, { author: "Ada" }), read],
      [threads({}, { publishedDate: undefined }), read],
      [threads({}, { publishedDate: "1 March 2026" }), read],
      [threads({}, { publishedDate: "2026-02-30T25:00:00Z" }), read],
      [threads({}, { content: null }), read],
    ] as const
    const matches = (path: string) => path.endsWith("/threads")
    expect(await failures(azure, cases, matches)).toEqual(
      [
        "with a comment of the thread 3 without its type",
        "with a comment of the thread 3 without its type",
        "with a comment whose deleted flag is not true or false",
        "with a comment of the thread 3 without its id",
        "with the comment 3:1 without its author's unique name",
        "with the comment 3:1 without its author's unique name",
        "with the comment 3:1 without its author's unique name",
        "with the comment 3:1 without an ISO 8601 publication time",
        "with the comment 3:1 without an ISO 8601 publication time",
        "with the comment 3:1 without an ISO 8601 publication time",
        "with the comment 3:1 without its text",
      ].map((missing) => `Error: ${THREADS} ${missing}`),
    )
  })
})

test("fields makina does not read, and a system comment without an author or an id, do not fail the feedback", async () => {
  await withForge(async (azure, forge) => {
    const comment = {
      id: 1,
      author: { ...ADA, imageUrl: "x", _links: {} },
      content: "Rename it",
      publishedDate: AT,
      commentType: "text",
      usersLiked: [],
    }
    const system = { commentType: "system", content: "updated the pull request" }
    azure.intercept((request) => {
      if (request.path.endsWith("/threads")) {
        const value = [
          { id: 3, status: "active", comments: [comment, system], properties: {}, extra: 1 },
        ]
        return jsonReply({ count: 1, value, extra: true })
      }
    })
    const feedback = await forge.feedback(1, { after: undefined, own: [] })
    expect(feedback.notes.map((note) => note.id)).toEqual(["3:1"])
    expect(feedback.changesRequested).toBe(true)
  })
})

test("a thread context whose rightFileStart line is 0 is kept as a file-level comment", async () => {
  await withForge(async (azure, forge) => {
    azure.intercept((request) => {
      if (request.path.endsWith("/threads")) {
        return jsonReply(
          threads({ threadContext: { filePath: "/src/a.ts", rightFileStart: { line: 0 } } }),
        )
      }
    })
    const feedback = await forge.feedback(1, { after: undefined, own: [] })
    expect(feedback.notes[0]).toMatchObject({ file: "src/a.ts" })
    expect(feedback.notes[0]?.line).toBeUndefined()
  })
})
