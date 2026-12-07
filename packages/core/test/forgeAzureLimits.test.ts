import { expect, test } from "bun:test"
import { azureForge } from "../src/forgeAzure.ts"
import { MAX_SERVICE_PAGES } from "../src/httpClient.ts"
import { mapSequentially } from "../src/sequential.ts"
import { FAKE_AZURE_LIMITS, type FakeAzureRepos, withFakeAzureRepos } from "./fakeAzureRepos.ts"
import { BAD_REQUEST, jsonReply, rejectionOf } from "./httpServer.ts"

const TOKEN = "test-token"
/** Entries per listing page, which the listing pages by. */
const PAGE_SIZE = 100

type Forge = ReturnType<typeof azureForge>

function withForge(body: (azure: FakeAzureRepos, forge: Forge) => Promise<void>) {
  const options = { project: "My Project", repository: "name", token: TOKEN }
  return withFakeAzureRepos(options, (azure) => {
    azure.addPullRequest({ sourceBranch: "plan/one" })
    return body(azure, azureForge(azure.connection, [], FAKE_AZURE_LIMITS))
  })
}

test("a posted comment answered without its ids is a failure, since nothing else tells it from a reviewer's", async () => {
  await withForge(async (azure, forge) => {
    const post = () => forge.comment(1, "Delivered.")
    const comments = (value: unknown) => ({ id: 3, comments: value })
    const cases = [
      [[], "the thread's id"],
      [{ comments: [{ id: 1 }] }, "the thread's id"],
      [{ id: "3", comments: [{ id: 1 }] }, "the thread's id"],
      [{ id: 3 }, "the comment's id"],
      [comments([]), "the comment's id"],
      [comments([{ content: "Delivered." }]), "the comment's id"],
      [comments([{ id: "1" }]), "the comment's id"],
    ] as const
    const matches = (path: string, method: string) => path.endsWith("/threads") && method === "POST"
    const messages = await mapSequentially(cases, async ([body]) => {
      azure.intercept((request) => {
        if (matches(request.path, request.method)) {
          return jsonReply(body)
        }
      })
      return String(await rejectionOf(post(), "comment"))
    })
    expect(messages).toEqual(
      cases.map(
        ([, missing]) =>
          `Error: Azure DevOps answered the new thread on the pull request 1 without ${missing}`,
      ),
    )
    // The interceptor answered every post, so the fake itself holds no thread.
    expect(() => azure.thread(1, 1)).toThrow("holds no thread 1")
  })
})

test("a listing longer than the client's page cap fails rather than answer part of it", async () => {
  await withForge(async (azure, forge) => {
    const extra = MAX_SERVICE_PAGES * PAGE_SIZE
    for (const _ of Array.from({ length: extra })) {
      azure.addPullRequest({ sourceBranch: "plan/one", fork: true })
    }
    const error = await rejectionOf(forge.findRequest("plan/one"), "findRequest")
    expect(String(error)).toBe(
      `Error: Azure DevOps listed the active pull requests of the branch plan/one on more than ${MAX_SERVICE_PAGES} pages`,
    )
  })
})

test("no failure message quotes the token", async () => {
  await withForge(async (azure, forge) => {
    azure.intercept(() => jsonReply({ message: `bad token ${TOKEN}` }, BAD_REQUEST))
    const error = await rejectionOf(forge.readRequest(1), "readRequest")
    expect(String(error)).toContain("Azure DevOps refused GET")
    expect(String(error)).toContain("bad token [redacted]")
    expect(String(error)).not.toContain(TOKEN)
  })
})
