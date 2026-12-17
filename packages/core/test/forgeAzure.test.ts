import { expect, test } from "bun:test"
import {
  AUTHORIZATION_HEADER,
  USER_AGENT_HEADER,
  X_TFS_FEDAUTHREDIRECT_HEADER,
} from "../src/externalKeys.ts"
import { azureForge } from "../src/forgeAzure.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { basicAuthorization } from "../src/serviceToken.ts"
import { FAKE_AZURE_LIMITS, type FakeAzureRepos, withFakeAzureRepos } from "./fakeAzureRepos.ts"
import { fakeCommit } from "./fakeAzureReposState.ts"
import { BAD_REQUEST, NOT_FOUND, rejectionOf, UNAUTHORIZED } from "./httpServer.ts"

const PROJECT = "My Project"
const REPOSITORY = "name"
const TOKEN = "test-token"
/** Where the fake's requests land: each name one encoded segment. */
const REPOSITORY_PATH = "/org/My%20Project/_apis/git/repositories/name"
const REVIEWERS = ["ada@example.test"]
/** Commits the merge puts on the target branch. */
const MERGE_SEED = 502
const MERGE_COMMIT = fakeCommit(MERGE_SEED)
/** A pull request id as a person reads it. */
const SHOWN_ID = 7
/** Azure DevOps' status for a pull request whose branches already have an active one. */
const CONFLICT = 409
/** A number that is no whole number. */
const FRACTION = 1.5
/** A pull request number no pull request has. */
const MISSING_ID = 99
/** Azure DevOps' limits on a title and a description, in characters. */
const TITLE_LIMIT = 400
const DESCRIPTION_LIMIT = 4000
/** Entries per listing page, which the listing pages by. */
const PAGE_SIZE = 100

type Forge = ReturnType<typeof azureForge>

const DRAFT = { branch: "plan/one", base: "main", title: "Plan one", body: "Tasks", draft: false }

function withForge(body: (azure: FakeAzureRepos, forge: Forge) => Promise<void>): Promise<void> {
  const options = { project: PROJECT, repository: REPOSITORY, token: TOKEN }
  return withFakeAzureRepos(options, (azure) =>
    body(azure, azureForge(azure.connection, REVIEWERS, FAKE_AZURE_LIMITS)),
  )
}

test("azureForge names Azure DevOps pull requests and refuses a head ref, which Azure DevOps does not keep", () => {
  const forge = azureForge(
    {
      apiUrl: "https://dev.azure.com/org",
      project: PROJECT,
      repository: REPOSITORY,
      token: TOKEN,
    },
    REVIEWERS,
  )
  expect(forge.name).toBe("Azure DevOps")
  expect(forge.requestNoun).toBe("pull request")
  expect(() => forge.headRef(SHOWN_ID)).toThrow(
    "refused: Azure DevOps keeps no ref for a pull request's head, so a merged head that this repository no longer holds cannot be fetched",
  )
  expect(() => forge.headRef(0)).toThrow("is not a positive whole number")
})

test("every request carries the token as a basic credential with no user name, api-version 7.0, a generic user agent and asks for a refusal rather than a sign-in redirect", async () => {
  await withForge(async (azure, forge) => {
    azure.addPullRequest({ sourceBranch: "plan/one" })
    await forge.readRequest(1)
    const [request] = azure.requests
    expect(request?.path).toBe(`${REPOSITORY_PATH}/pullrequests/1`)
    expect(request?.query["api-version"]).toBe("7.0")
    expect(request?.headers.get(AUTHORIZATION_HEADER)).toBe(basicAuthorization("", TOKEN))
    expect(request?.headers.get(USER_AGENT_HEADER)).toBe("makina")
    expect(request?.headers.get(X_TFS_FEDAUTHREDIRECT_HEADER)).toBe("Suppress")
  })
})

test("findRequest answers the lowest active id of the branch from the repository itself, never a fork's", async () => {
  await withForge(async (azure, forge) => {
    azure.addPullRequest({ sourceBranch: "plan/one", fork: true })
    azure.addPullRequest({ sourceBranch: "plan/one", status: "abandoned" })
    const lower = azure.addPullRequest({ sourceBranch: "plan/one" })
    const release = azure.addPullRequest({ sourceBranch: "plan/one", targetBranch: "release" })
    const found = await forge.findRequest("plan/one")
    expect(found).toEqual({
      number: lower,
      url: `${azure.url}/My%20Project/_git/name/pullrequest/${lower}`,
      state: "open",
      head: fakeCommit(lower),
      target: "main",
    })
    expect(azure.requests[0]?.query).toMatchObject({
      "searchCriteria.status": "active",
      "searchCriteria.sourceRefName": "refs/heads/plan/one",
    })
    expect((await forge.findRequest("plan/one", undefined, "release"))?.number).toBe(release)
  })
})

test("findRequest follows the listing's pages and answers undefined when no request is active", async () => {
  await withForge(async (azure, forge) => {
    const own = azure.addPullRequest({ sourceBranch: "plan/one" })
    for (const _ of Array.from({ length: PAGE_SIZE })) {
      azure.addPullRequest({ sourceBranch: "plan/one", fork: true })
    }
    expect((await forge.findRequest("plan/one"))?.number).toBe(own)
    expect(azure.requests.map((request) => request.query.$skip)).toEqual(["0", String(PAGE_SIZE)])
    expect(await forge.findRequest("plan/none")).toBeUndefined()
  })
})

test("openRequest opens a pull request, a draft when asked, and reads its head from the branch", async () => {
  await withForge(async (azure, forge) => {
    azure.setBranch("plan/one", fakeCommit(SHOWN_ID))
    azure.setBranch("plan/two", fakeCommit(MERGE_SEED))
    const opened = await forge.openRequest(DRAFT)
    expect(opened).toMatchObject({ number: 1, state: "open", head: fakeCommit(SHOWN_ID) })
    expect(azure.requests[0]?.method).toBe("POST")
    expect(azure.requests[0]?.path).toBe(`${REPOSITORY_PATH}/pullrequests`)
    expect(azure.requests[0]?.body).toEqual({
      sourceRefName: "refs/heads/plan/one",
      targetRefName: "refs/heads/main",
      title: "Plan one",
      description: "Tasks",
      isDraft: false,
    })
    await forge.openRequest({ ...DRAFT, branch: "plan/two", draft: true })
    expect(azure.pullRequest(2).isDraft).toBe(true)
  })
})

test("openRequest keeps the title and the description within Azure DevOps' limits", async () => {
  await withForge(async (azure, forge) => {
    azure.setBranch("plan/one", fakeCommit(SHOWN_ID))
    const title = `${"t".repeat(TITLE_LIMIT)}x`
    const body = `${"b".repeat(DESCRIPTION_LIMIT)}x`
    await forge.openRequest({ ...DRAFT, title, body })
    const sent = azure.pullRequest(1)
    expect(sent.title.length).toBeLessThanOrEqual(TITLE_LIMIT)
    expect(sent.description.length).toBeLessThanOrEqual(DESCRIPTION_LIMIT)
    expect(sent.title).toContain("characters omitted")
    expect(sent.description).toContain("characters omitted")
    azure.setBranch("plan/two", fakeCommit(MERGE_SEED))
    await forge.openRequest({ ...DRAFT, branch: "plan/two", title: "short", body: "short" })
    expect([azure.pullRequest(2).title, azure.pullRequest(2).description]).toEqual([
      "short",
      "short",
    ])
  })
})

test("openRequest answers the active request of its branch when Azure DevOps refuses a second with 409", async () => {
  await withForge(async (azure, forge) => {
    const existing = azure.addPullRequest({ sourceBranch: "plan/one" })
    expect((await forge.openRequest(DRAFT)).number).toBe(existing)
    expect(azure.requests.map((request) => request.method)).toEqual(["POST", "GET"])
    expect(azure.requests[1]?.path).toBe(`${REPOSITORY_PATH}/pullrequests`)
  })
})

test("openRequest rethrows Azure DevOps' 409 when its branch has no active request of the repository's own", async () => {
  await withForge(async (azure, forge) => {
    azure.addPullRequest({ sourceBranch: "plan/one", fork: true })
    azure.intercept((request) => {
      if (request.method === "POST") {
        return Response.json({ message: "TF401179" }, { status: CONFLICT })
      }
    })
    const error = await rejectionOf(forge.openRequest(DRAFT), "openRequest")
    expect(error).toBeInstanceOf(HttpRequestError)
    expect((error as HttpRequestError).status).toBe(CONFLICT)
    expect(String(error)).toContain("Azure DevOps refused POST")
    expect(azure.requests.map((request) => request.method)).toEqual(["POST", "GET"])
  })
})

test("a refused open creates nothing and reads nothing more", async () => {
  await withForge(async (azure, forge) => {
    const error = await rejectionOf(forge.openRequest(DRAFT), "openRequest")
    expect((error as HttpRequestError).status).toBe(BAD_REQUEST)
    expect(azure.requests.map((request) => request.method)).toEqual(["POST"])
    expect(() => azure.pullRequest(1)).toThrow("holds no pull request 1")
  })
})

test("readRequest reads an active, a conflicted, an abandoned and a not yet merged request", async () => {
  await withForge(async (azure, forge) => {
    const id = azure.addPullRequest({ sourceBranch: "plan/one" })
    expect(await forge.readRequest(id)).toMatchObject({ state: "open", head: fakeCommit(id) })
    azure.setMergeStatus(id, "queued")
    expect((await forge.readRequest(id)).conflicted).toBeUndefined()
    azure.setMergeStatus(id, "rejectedByPolicy")
    expect((await forge.readRequest(id)).conflicted).toBeUndefined()
    azure.setMergeStatus(id, null)
    expect((await forge.readRequest(id)).conflicted).toBeUndefined()
    azure.setMergeStatus(id, "conflicts")
    expect((await forge.readRequest(id)).conflicted).toBe(true)
    azure.abandon(id)
    expect(await forge.readRequest(id)).toEqual({
      number: id,
      url: `${azure.url}/My%20Project/_git/name/pullrequest/${id}`,
      state: "closed",
      head: fakeCommit(id),
      target: "main",
    })
  })
})

test("readRequest names the branch a pull request merges into, without the ref prefix", async () => {
  await withForge(async (azure, forge) => {
    const id = azure.addPullRequest({ sourceBranch: "plan/one", targetBranch: "release/1" })
    azure.complete(id, MERGE_COMMIT)
    expect(await forge.readRequest(id)).toMatchObject({ state: "merged", target: "release/1" })
  })
})

test("readRequest names the merge commit of a completed request, else its head", async () => {
  await withForge(async (azure, forge) => {
    const merged = azure.addPullRequest({ sourceBranch: "plan/one" })
    const forwarded = azure.addPullRequest({ sourceBranch: "plan/two" })
    azure.complete(merged, MERGE_COMMIT)
    azure.complete(forwarded)
    expect(await forge.readRequest(merged)).toMatchObject({ state: "merged", merged: MERGE_COMMIT })
    expect((await forge.readRequest(forwarded)).merged).toBe(fakeCommit(forwarded))
    azure.setMergeStatus(merged, "conflicts")
    expect((await forge.readRequest(merged)).conflicted).toBeUndefined()
  })
})

test("comment posts the text unchanged as a resolved thread of one comment, and answers its id", async () => {
  await withForge(async (azure, forge) => {
    const id = azure.addPullRequest({ sourceBranch: "plan/one" })
    const text = "What changed:\n/merge\n  /close\n@all see src/a"
    const posted = await forge.comment(id, text)
    const [request] = azure.requests
    expect(request?.method).toBe("POST")
    expect(request?.path).toBe(`${REPOSITORY_PATH}/pullrequests/${id}/threads`)
    expect(request?.body).toEqual({
      comments: [{ parentCommentId: 0, content: text, commentType: "text" }],
      status: "closed",
    })
    expect(posted).toBe("1:1")
    expect(azure.thread(id, 1).status).toBe("closed")
    expect(azure.thread(id, 1).comments[0]?.content).toBe(text)
    const bot = azureForge(azure.connection, ["makina-bot@example.test"], FAKE_AZURE_LIMITS)
    const { notes } = await bot.feedback(id, { after: undefined, own: [] })
    expect(notes.map((note) => note.id)).toEqual([posted])
  })
})

test("a number that is no positive safe integer is refused before any request", async () => {
  await withForge(async (azure, forge) => {
    const numbers = [0, -1, FRACTION, Number.MAX_SAFE_INTEGER + 1]
    const errors = await Promise.all(
      numbers.map((number) => rejectionOf(forge.readRequest(number), "readRequest")),
    )
    expect(errors.map(String)).toEqual(
      numbers.map(
        (number) =>
          `Error: refused: the Azure DevOps pull request number ${number} is not a positive whole number`,
      ),
    )
    await rejectionOf(forge.comment(0, "x"), "comment")
    await rejectionOf(forge.feedback(-1, { after: undefined, own: [] }), "feedback")
    expect(azure.requests).toEqual([])
  })
})

test("a refused token and a missing repository fail with their status, never quoting the token", async () => {
  await withFakeAzureRepos(
    { project: PROJECT, repository: REPOSITORY, token: TOKEN },
    async (azure) => {
      const refused = azureForge(
        { ...azure.connection, token: "wrong-token" },
        REVIEWERS,
        FAKE_AZURE_LIMITS,
      )
      const missing = azureForge(
        { ...azure.connection, repository: "absent" },
        REVIEWERS,
        FAKE_AZURE_LIMITS,
      )
      const unauthorized = await rejectionOf(refused.readRequest(1), "readRequest")
      const notFound = await rejectionOf(missing.findRequest("plan/one"), "findRequest")
      expect((unauthorized as HttpRequestError).status).toBe(UNAUTHORIZED)
      const absent = await rejectionOf(
        azureForge(azure.connection, REVIEWERS, FAKE_AZURE_LIMITS).readRequest(MISSING_ID),
        "readRequest",
      )
      expect((absent as HttpRequestError).status).toBe(NOT_FOUND)
      expect(String(unauthorized)).toContain("Azure DevOps refused GET")
      expect((notFound as HttpRequestError).status).toBe(NOT_FOUND)
      expect(String(notFound)).toContain("/repositories/absent/pullrequests")
      expect(String(unauthorized)).not.toContain("wrong-token")
      expect(String(notFound)).not.toContain(TOKEN)
      expect(String(unauthorized)).not.toContain(Buffer.from(":wrong-token").toString("base64"))
    },
  )
})
