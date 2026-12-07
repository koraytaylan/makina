import { expect, test } from "bun:test"
import { azureForge } from "../src/forgeAzure.ts"
import { mapSequentially } from "../src/sequential.ts"
import { FAKE_AZURE_LIMITS, type FakeAzureRepos, withFakeAzureRepos } from "./fakeAzureRepos.ts"
import { fakeCommit } from "./fakeAzureReposState.ts"
import { jsonReply, rejectionOf } from "./httpServer.ts"

const REPOSITORY_PATH = "/org/My%20Project/_apis/git/repositories/name"
const SHOWN_ID = 7
const OTHER_SEED = 502

type Forge = ReturnType<typeof azureForge>

function withForge(body: (azure: FakeAzureRepos, forge: Forge) => Promise<void>): Promise<void> {
  const options = { project: "My Project", repository: "name", token: "test-token" }
  return withFakeAzureRepos(options, (azure) =>
    body(azure, azureForge(azure.connection, [], FAKE_AZURE_LIMITS)),
  )
}

/** The failure message of each case's call, made one after another while the refs listing answers its body. */
async function failures(
  azure: FakeAzureRepos,
  cases: readonly (readonly [unknown, () => Promise<unknown>])[],
): Promise<string[]> {
  const messages = await mapSequentially(cases, async ([body, call]) => {
    azure.intercept((request) => {
      if (request.path.endsWith("/refs")) {
        return jsonReply(body)
      }
    })
    return String(await rejectionOf(call(), "call"))
  })
  // A read that fails closed changed nothing: the fake saw only GETs.
  if (!azure.requests.every((request) => request.method === "GET")) {
    throw new Error("a read that failed closed sent a request that changes the service")
  }
  return messages
}

test("a request whose merge is not computed yet has its head read from its source branch, matched by exact name", async () => {
  await withForge(async (azure, forge) => {
    const id = azure.addPullRequest({ sourceBranch: "plan/one", sourceCommit: null })
    azure.setBranch("plan/one-more", fakeCommit(OTHER_SEED))
    azure.setBranch("plan/one", fakeCommit(SHOWN_ID))
    const found = await forge.findRequest("plan/one")
    expect(found).toMatchObject({ number: id, head: fakeCommit(SHOWN_ID) })
    const [, refs] = azure.requests
    expect(refs?.path).toBe(`${REPOSITORY_PATH}/refs`)
    expect(refs?.query.filter).toBe("heads/plan/one")
    expect((await forge.readRequest(id)).head).toBe(fakeCommit(SHOWN_ID))
  })
})

test("a head that cannot be told fails the read naming the pull request", async () => {
  await withForge(async (azure, forge) => {
    const id = azure.addPullRequest({ sourceBranch: "plan/one", sourceCommit: null })
    azure.removeBranch("plan/one")
    azure.setBranch("plan/one-more", fakeCommit(OTHER_SEED))
    const error = await rejectionOf(forge.readRequest(id), "readRequest")
    expect(String(error)).toBe(
      `Error: Azure DevOps answered the pull request ${id} without a head commit, and the branch plan/one names none`,
    )
  })
})

test("a head read from the source branch fails closed when the refs reply is malformed", async () => {
  await withForge(async (azure, forge) => {
    const id = azure.addPullRequest({ sourceBranch: "plan/one", sourceCommit: null })
    const read = () => forge.readRequest(id)
    const cases = [
      [{ items: [] }, read],
      [{ value: [{ name: "refs/heads/plan/one" }] }, read],
      [{ value: [{ name: "refs/heads/plan/one", objectId: "abc" }] }, read],
      [{ value: [{ name: "refs/heads/plan/one", objectId: 7 }] }, read],
      [{ value: [{ name: "refs/heads/plan/other", objectId: fakeCommit(OTHER_SEED) }] }, read],
      [{ value: [] }, read],
    ] as const
    expect(await failures(azure, cases)).toEqual([
      "Error: Azure DevOps answered the branch plan/one with a page that is not a list",
      ...Array.from(
        { length: cases.length - 1 },
        () =>
          "Error: Azure DevOps answered the pull request 1 without a head commit, and the branch plan/one names none",
      ),
    ])
  })
})
