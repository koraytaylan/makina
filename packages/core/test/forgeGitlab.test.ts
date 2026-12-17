import { expect, test } from "bun:test"
import {
  PRIVATE_TOKEN_HEADER,
  SOURCE_BRANCH_KEY,
  TARGET_BRANCH_KEY,
  USER_AGENT_HEADER,
} from "../src/externalKeys.ts"
import { gitlabForge } from "../src/forgeGitlab.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { FAKE_GITLAB_LIMITS, type FakeGitlab, withFakeGitlab } from "./fakeGitlab.ts"
import { fakeCommit } from "./fakeGitlabState.ts"
import { NOT_FOUND, rejectionOf, UNAUTHORIZED } from "./httpServer.ts"

const PROJECT = "group/subgroup/name"
/** The project path as GitLab requires it in a URL: each slash encoded. */
const ENCODED_PROJECT = ["group", "subgroup", "name"].join("%2F")
const TOKEN = "test-token"
/** A fork's project id, distinct from the project's own (1). */
const FORK_PROJECT_ID = 2
/** Commits the merges put on the target branch. */
const SQUASH_SEED = 501
const MERGE_SEED = 502
const SQUASH_COMMIT = fakeCommit(SQUASH_SEED)
const MERGE_COMMIT = fakeCommit(MERGE_SEED)
/** A merge request iid as a person reads it. */
const SHOWN_IID = 7
/** GitLab's status for a merge request whose source branch already has an open one. */
const CONFLICT = 409
/** A number that is no whole number. */
const FRACTION = 1.5
/** A merge request number no merge request has. */
const MISSING_IID = 99

function withForge(
  body: (gitlab: FakeGitlab, forge: ReturnType<typeof gitlabForge>) => Promise<void>,
  pageSize?: number,
): Promise<void> {
  return withFakeGitlab({ project: PROJECT, token: TOKEN, pageSize }, (gitlab) =>
    body(gitlab, gitlabForge(gitlab.connection, FAKE_GITLAB_LIMITS)),
  )
}

test("gitlabForge names GitLab merge requests and keeps their head under the iid's ref", () => {
  const forge = gitlabForge({
    apiUrl: "https://gitlab.test/api/v4",
    project: PROJECT,
    token: TOKEN,
  })
  expect(forge.name).toBe("GitLab")
  expect(forge.requestNoun).toBe("merge request")
  expect(forge.headRef(SHOWN_IID)).toBe(`refs/merge-requests/${SHOWN_IID}/head`)
})

test("every request carries the token in PRIVATE-TOKEN and a generic user agent, at the encoded project path", async () => {
  await withForge(async (gitlab, forge) => {
    gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    await forge.readRequest(1)
    const [request] = gitlab.requests
    expect(request?.path).toBe(`/api/v4/projects/${ENCODED_PROJECT}/merge_requests/1`)
    expect(request?.headers.get(PRIVATE_TOKEN_HEADER)).toBe(TOKEN)
    expect(request?.headers.get(USER_AGENT_HEADER)).toBe("makina")
    expect(request?.headers.get("authorization")).toBeNull()
  })
})

test("findRequest answers the lowest open iid of the branch from the project itself, never a fork's", async () => {
  await withForge(async (gitlab, forge) => {
    gitlab.addMergeRequest({ sourceBranch: "plan/one", sourceProjectId: FORK_PROJECT_ID })
    gitlab.addMergeRequest({ sourceBranch: "plan/one", state: "closed" })
    const lower = gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    gitlab.addMergeRequest({ sourceBranch: "plan/other" })
    const found = await forge.findRequest("plan/one")
    expect(found).toEqual({
      number: lower,
      url: `https://gitlab.test/${PROJECT}/-/merge_requests/${lower}`,
      state: "open",
      head: fakeCommit(lower),
      target: "main",
    })
    expect(gitlab.requests[0]?.query).toMatchObject({
      state: "opened",
      [SOURCE_BRANCH_KEY]: "plan/one",
    })
    const release = gitlab.addMergeRequest({ sourceBranch: "plan/one", targetBranch: "release" })
    expect((await forge.findRequest("plan/one", undefined, "release"))?.number).toBe(release)
  })
})

test("findRequest follows the listing's pages and answers undefined when no request is open", async () => {
  await withForge(async (gitlab, forge) => {
    const first = gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    expect((await forge.findRequest("plan/one"))?.number).toBe(first)
    expect(gitlab.requests.map((request) => request.query.page ?? "1")).toEqual(["1", "2", "3"])
    expect(await forge.findRequest("plan/none")).toBeUndefined()
  }, 1)
})

test("openRequest opens a merge request and opens a draft with GitLab's Draft: title prefix", async () => {
  await withForge(async (gitlab, forge) => {
    const draft = {
      branch: "plan/one",
      base: "main",
      title: "Plan one",
      body: "Tasks",
      draft: false,
    }
    const opened = await forge.openRequest(draft)
    expect(opened).toMatchObject({ number: 1, state: "open", head: fakeCommit(1) })
    expect(gitlab.requests[0]?.body).toEqual({
      [SOURCE_BRANCH_KEY]: "plan/one",
      [TARGET_BRANCH_KEY]: "main",
      title: "Plan one",
      description: "Tasks",
    })
    await forge.openRequest({ ...draft, branch: "plan/two", draft: true })
    expect(gitlab.mergeRequest(2).title).toBe("Draft: Plan one")
  })
})

test("openRequest answers the open request of its branch when GitLab refuses a second with 409", async () => {
  await withForge(async (gitlab, forge) => {
    const existing = gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    const draft = { branch: "plan/one", base: "main", title: "Plan one", body: "", draft: false }
    expect((await forge.openRequest(draft)).number).toBe(existing)
    expect(gitlab.requests.map((request) => request.method)).toEqual(["POST", "GET"])
  })
})

test("openRequest rethrows GitLab's 409 when its branch has no open request of the project's own", async () => {
  await withForge(async (gitlab, forge) => {
    gitlab.intercept((request) => {
      if (request.method === "POST") {
        return Response.json({ message: ["conflict"] }, { status: CONFLICT })
      }
    })
    const draft = { branch: "plan/one", base: "main", title: "Plan one", body: "", draft: false }
    const error = await rejectionOf(forge.openRequest(draft), "openRequest")
    expect(error).toBeInstanceOf(HttpRequestError)
    expect((error as HttpRequestError).status).toBe(CONFLICT)
    expect(String(error)).toContain("GitLab refused POST")
    expect(gitlab.requests.map((request) => request.method)).toEqual(["POST", "GET"])
  })
})

test("readRequest reads an open, a conflicted, a locked and a closed merge request", async () => {
  await withForge(async (gitlab, forge) => {
    const iid = gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    expect(await forge.readRequest(iid)).toMatchObject({ state: "open", head: fakeCommit(iid) })
    expect((await forge.readRequest(iid)).conflicted).toBeUndefined()
    gitlab.setConflicted(iid, true)
    expect((await forge.readRequest(iid)).conflicted).toBe(true)
    gitlab.lock(iid)
    expect((await forge.readRequest(iid)).state).toBe("open")
    gitlab.close(iid)
    expect(await forge.readRequest(iid)).toEqual({
      number: iid,
      url: `https://gitlab.test/${PROJECT}/-/merge_requests/${iid}`,
      state: "closed",
      head: fakeCommit(iid),
      target: "main",
    })
  })
})

test("readRequest names the branch a merge request merges into", async () => {
  await withForge(async (gitlab, forge) => {
    const iid = gitlab.addMergeRequest({ sourceBranch: "plan/one", targetBranch: "release" })
    gitlab.merge(iid, { mergeCommit: MERGE_COMMIT })
    expect(await forge.readRequest(iid)).toMatchObject({ state: "merged", target: "release" })
  })
})

test("readRequest names the squash commit, else the merge commit, else the head of a fast-forward merge", async () => {
  await withForge(async (gitlab, forge) => {
    const squashed = gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    const merged = gitlab.addMergeRequest({ sourceBranch: "plan/two" })
    const forwarded = gitlab.addMergeRequest({ sourceBranch: "plan/three" })
    gitlab.merge(squashed, { squashCommit: SQUASH_COMMIT, mergeCommit: MERGE_COMMIT })
    gitlab.merge(merged, { mergeCommit: MERGE_COMMIT })
    gitlab.merge(forwarded)
    expect(await forge.readRequest(squashed)).toMatchObject({
      state: "merged",
      merged: SQUASH_COMMIT,
    })
    expect((await forge.readRequest(merged)).merged).toBe(MERGE_COMMIT)
    expect((await forge.readRequest(forwarded)).merged).toBe(fakeCommit(forwarded))
  })
})

test("comment posts the text as one note, with nothing added, and answers the note's id", async () => {
  await withForge(async (gitlab, forge) => {
    const iid = gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    const posted = await forge.comment(iid, "Delivered.")
    const [request] = gitlab.requests
    expect(request?.method).toBe("POST")
    expect(request?.path).toBe(`/api/v4/projects/${ENCODED_PROJECT}/merge_requests/${iid}/notes`)
    expect(request?.body).toEqual({ body: "Delivered." })
    // The token's account as a Developer of the project, so its note is read back as feedback.
    gitlab.addMember({ id: 900, username: "makina-bot", accessLevel: 30 })
    const { notes } = await forge.feedback(iid, { after: undefined, own: [] })
    expect(notes.map((note) => note.id)).toEqual([posted])
  })
})

test("no line of a note or a description reaches GitLab as a quick action", async () => {
  await withForge(async (gitlab, forge) => {
    const iid = gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    await forge.comment(iid, "What changed:\n/merge\n  /close\nsee src/a and /makina-implement")
    expect(gitlab.requests.at(-1)?.body).toEqual({
      body: "What changed:\n\\/merge\n  \\/close\nsee src/a and /makina-implement",
    })
    await forge.openRequest({
      branch: "plan/two",
      base: "main",
      title: "Two",
      body: "Tasks landed:\n/assign @all",
      draft: false,
    })
    expect(gitlab.requests.at(-1)?.body).toMatchObject({
      description: "Tasks landed:\n\\/assign @all",
    })
  })
})

test("a number that is no positive safe integer is refused before any request", async () => {
  await withForge(async (gitlab, forge) => {
    const numbers = [0, -1, FRACTION, Number.MAX_SAFE_INTEGER + 1]
    const errors = await Promise.all(
      numbers.map((number) => rejectionOf(forge.readRequest(number), "readRequest")),
    )
    expect(errors.map(String)).toEqual(
      numbers.map(
        (number) =>
          `Error: refused: the GitLab merge request number ${number} is not a positive whole number`,
      ),
    )
    expect(() => forge.headRef(0)).toThrow("is not a positive whole number")
    await rejectionOf(forge.comment(0, "x"), "comment")
    await rejectionOf(forge.feedback(-1, { after: undefined, own: [] }), "feedback")
    expect(gitlab.requests).toEqual([])
  })
})

test("a refused token and a missing project fail with their status, never quoting the token", async () => {
  await withFakeGitlab({ project: PROJECT, token: TOKEN }, async (gitlab) => {
    const refused = gitlabForge({ ...gitlab.connection, token: "wrong-token" }, FAKE_GITLAB_LIMITS)
    const missing = gitlabForge(
      { ...gitlab.connection, project: "group/absent" },
      FAKE_GITLAB_LIMITS,
    )
    const unauthorized = await rejectionOf(refused.readRequest(1), "readRequest")
    const notFound = await rejectionOf(missing.findRequest("plan/one"), "findRequest")
    expect((unauthorized as HttpRequestError).status).toBe(UNAUTHORIZED)
    expect(String(unauthorized)).toContain("GitLab refused GET")
    expect(String(unauthorized)).toContain("with 401: 401 Unauthorized")
    expect((notFound as HttpRequestError).status).toBe(NOT_FOUND)
    expect(String(notFound)).toContain("/projects/group%2Fabsent/merge_requests with 404")
    expect(String(unauthorized)).not.toContain("wrong-token")
    expect(String(notFound)).not.toContain(TOKEN)
  })
})

test("a merge request iid not in the project fails with 404", async () => {
  await withForge(async (_gitlab, forge) => {
    const error = await rejectionOf(forge.readRequest(MISSING_IID), "readRequest")
    expect((error as HttpRequestError).status).toBe(NOT_FOUND)
  })
})
