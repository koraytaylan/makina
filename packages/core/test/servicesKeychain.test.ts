import { expect, test } from "bun:test"
import { PATH_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import type { KeychainPorts } from "../src/keychainToken.ts"
import { workSourceOf } from "../src/services.ts"
import { parsedLines } from "./configRefusal.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { FAKE_GITLAB_LIMITS, withFakeGitlab } from "./fakeGitlab.ts"
import { remoteFixture } from "./gitRemoteFixtures.ts"
import { FAST_LIMITS, rejectionOf } from "./httpServer.ts"
import { TOKEN } from "./sourceJiraFixture.ts"

const NOT_FOUND = 44

/** A repository whose `origin` is `url`; nothing ever contacts it. */
async function repositoryWithOrigin(url: string): Promise<string> {
  const { root } = await remoteFixture()
  await gitOk(root, ["remote", "add", "origin", url])
  return root
}

/** A macOS keychain holding `token` for `account` alone, whose reads are recorded. */
function keychainHolding(
  account: string,
  token: string,
): { ports: KeychainPorts; reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    ports: {
      platform: () => "macos",
      loginPath: () => Promise.resolve(""),
      run: (_executable, args) => {
        const asked = args.at(args.indexOf("-a") + 1) ?? ""
        reads.push(asked)
        if (asked === account) {
          return Promise.resolve({ ended: "exited", code: 0, stdout: `${token}\n`, stderr: "" })
        }
        return Promise.resolve({ ended: "exited", code: NOT_FOUND, stdout: "", stderr: "" })
      },
    },
  }
}

test("a GitHub source signs in with the keychain token filed under the host of its API address", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("git@gitlab.com:other/mirror.git")
    const config = parsedLines(
      "[github]",
      'token_source = "keychain"',
      `api_url = "${fake.url}"`,
      'repository = "acme/widgets"',
      "[source]",
      'kind = "github"',
      'approve = "manual"',
    )
    fake.addIssue({ title: "Add a flag", labels: ["makina"] })
    const { ports, reads } = keychainHolding(`github:${new URL(fake.url).host}`, TOKEN)
    const source = await workSourceOf({
      root,
      config,
      environment: { [PATH_KEY]: "" },
      limits: FAST_LIMITS,
      ports,
    })
    expect((await source?.items())?.map((item) => item.title)).toEqual(["Add a flag"])
    expect(reads).toEqual([`github:${new URL(fake.url).host}`])
  })
})

test("a GitLab source signs in with the keychain token filed under its own host", async () => {
  await withFakeGitlab({ project: "group/widgets", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("git@github.com:other/mirror.git")
    const config = parsedLines(
      "[gitlab]",
      'token_source = "keychain"',
      `api_url = "${fake.url}"`,
      'project = "group/widgets"',
      "[source]",
      'kind = "gitlab"',
      'approve = "manual"',
    )
    fake.addIssue({ title: "Add a flag", labels: ["makina"] })
    const { ports } = keychainHolding(`gitlab:${new URL(fake.url).host}`, TOKEN)
    const source = await workSourceOf({
      root,
      config,
      environment: { [PATH_KEY]: "" },
      limits: FAKE_GITLAB_LIMITS,
      ports,
    })
    expect((await source?.items())?.map((item) => item.title)).toEqual(["Add a flag"])
  })
})

test("a source with nothing in the keychain for its host is refused before any request, naming the login command", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("git@gitlab.com:other/mirror.git")
    const config = parsedLines(
      "[github]",
      'token_source = "keychain"',
      `api_url = "${fake.url}"`,
      'repository = "acme/widgets"',
      "[source]",
      'kind = "github"',
      'approve = "manual"',
    )
    const { ports } = keychainHolding("github:somewhere.else", TOKEN)
    const error = await rejectionOf(
      workSourceOf({ root, config, environment: { [PATH_KEY]: "" }, limits: FAST_LIMITS, ports }),
      "source",
    )
    expect((error as Error).message).toContain(
      `run makina auth login github --host ${new URL(fake.url).host} in a terminal`,
    )
    expect(fake.requests).toEqual([])
  })
})
