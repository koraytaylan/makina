import { expect, test } from "bun:test"
import { PATH_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { deliveryService, workSourceOf } from "../src/services.ts"
import { parsedLines } from "./configRefusal.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { remoteFixture } from "./gitRemoteFixtures.ts"
import { FAST_LIMITS, rejectionOf } from "./httpServer.ts"
import { programStub } from "./programStub.ts"
import { TOKEN } from "./sourceJiraFixture.ts"

const githubStub = (body: string): Promise<string> => programStub("gh", body)

/** A repository whose `origin` is `url`; nothing ever contacts it. */
async function repositoryWithOrigin(url: string): Promise<string> {
  const { root } = await remoteFixture()
  await gitOk(root, ["remote", "add", "origin", url])
  return root
}

function githubSource(apiUrl: string): string[] {
  return [
    "[github]",
    'token_source = "gh"',
    `api_url = "${apiUrl}"`,
    'repository = "acme/widgets"',
    "[source]",
    'kind = "github"',
    'approve = "manual"',
  ]
}

test("a GitHub source signs in with the gh login when token_source says so, with no token variable set", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("git@gitlab.com:other/mirror.git")
    fake.addIssue({ title: "Add a flag", labels: ["makina"] })
    const environment = { [PATH_KEY]: await githubStub(`echo ${TOKEN}`) }
    const source = await workSourceOf({
      root,
      config: parsedLines(...githubSource(fake.url)),
      environment,
      limits: FAST_LIMITS,
    })
    expect((await source?.items())?.map((item) => item.title)).toEqual(["Add a flag"])
  })
})

test("a GitHub source whose gh holds no login is refused before any request", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("git@gitlab.com:other/mirror.git")
    const environment = { [PATH_KEY]: await githubStub("exit 1") }
    const error = await rejectionOf(
      workSourceOf({
        root,
        config: parsedLines(...githubSource(fake.url)),
        environment,
        limits: FAST_LIMITS,
      }),
      "source",
    )
    expect((error as Error).message).toContain("gh holds no login for 127.0.0.1")
    expect(fake.requests).toEqual([])
  })
})

test("a delivery to GitHub signs in with the gh login when token_source says so", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("git@github.com:acme/widgets.git")
    const config = parsedLines(
      "[github]",
      'token_source = "gh"',
      `api_url = "${fake.url}"`,
      'repository = "acme/widgets"',
      "[delivery]",
      'kind = "pull_request"',
    )
    const environment = { [PATH_KEY]: await githubStub(`echo ${TOKEN}`) }
    const service = await deliveryService({ root, config, environment, limits: FAST_LIMITS })
    expect(await service.forge.findRequest("makina/one")).toBeUndefined()
    expect(fake.requests.map((request) => request.path)).toEqual(["/repos/acme/widgets/pulls"])
  })
})
