import { expect, test } from "bun:test"
import { gitOk } from "../src/git.ts"
import { workSourceOf } from "../src/services.ts"
import type { FactoryConfig } from "../src/types.ts"
import { parsedLines } from "./configRefusal.ts"
import { FAKE_GITLAB_LIMITS, withFakeGitlab } from "./fakeGitlab.ts"
import { remoteFixture } from "./gitRemoteFixtures.ts"
import { rejectionOf } from "./httpServer.ts"

const TOKEN = "test-token"
const TOKEN_VARIABLE = "FORGE_TOKEN"
const ENVIRONMENT = { [TOKEN_VARIABLE]: TOKEN }
const SOURCE = ["[source]", 'kind = "gitlab"', 'approve = "manual"']

/** A repository whose `origin` is `url`; nothing ever contacts it. */
async function repositoryWithOrigin(url: string): Promise<string> {
  const { root } = await remoteFixture()
  await gitOk(root, ["remote", "add", "origin", url])
  return root
}

function gitlab(apiUrl: string, ...more: string[]): string[] {
  return ["[gitlab]", 'token_env = "FORGE_TOKEN"', `api_url = "${apiUrl}"`, ...more]
}

async function sourceRefusal(root: string, config: FactoryConfig): Promise<string> {
  const error = await rejectionOf(
    workSourceOf({ root, config, environment: ENVIRONMENT }),
    "source",
  )
  return (error as Error).message
}

test("a GitLab source reads the project of a remote on the GitLab its API URL reaches", async () => {
  await withFakeGitlab({ project: "group/sub/widgets", token: TOKEN }, async (fake) => {
    const host = new URL(fake.url).hostname
    const root = await repositoryWithOrigin(`ssh://git@${host}/group/sub/widgets.git`)
    fake.addIssue({ title: "Add a flag", labels: ["makina"] })
    const source = await workSourceOf({
      root,
      config: parsedLines(...gitlab(fake.url), ...SOURCE),
      environment: ENVIRONMENT,
      limits: FAKE_GITLAB_LIMITS,
    })
    expect(source?.name).toBe("GitLab")
    expect((await source?.items())?.map((item) => item.title)).toEqual(["Add a flag"])
  })
})

test("a GitLab source reads the project its settings name, whatever the remote is", async () => {
  await withFakeGitlab({ project: "group/widgets", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("git@github.com:other/mirror.git")
    const config = parsedLines(...gitlab(fake.url, 'project = "group/widgets"'), ...SOURCE)
    const source = await workSourceOf({
      root,
      config,
      environment: ENVIRONMENT,
      limits: FAKE_GITLAB_LIMITS,
    })
    expect(await source?.items()).toEqual([])
    expect(fake.requests.map((request) => request.path)).toEqual([
      `/api/v4/projects/${encodeURIComponent("group/widgets")}/issues`,
    ])
  })
})

test("a GitLab source without a project is refused over a remote on another service", async () => {
  const root = await repositoryWithOrigin("git@github.com:acme/widgets.git")
  const config = parsedLines(...gitlab("https://gitlab.com/api/v4"), ...SOURCE)
  expect(await sourceRefusal(root, config)).toBe(
    "refused: the remote origin is on github.com, not on the GitLab that gitlab.api_url (https://gitlab.com/api/v4) reaches, so factory.toml must set gitlab.project",
  )
})

test("a GitLab source is refused without its [gitlab] table or with its token unset", async () => {
  const root = await repositoryWithOrigin("git@gitlab.com:acme/widgets.git")
  const untabled: FactoryConfig = {
    ...parsedLines(),
    source: { kind: "gitlab", approve: "manual", labels: ["makina"] },
  }
  expect(await sourceRefusal(root, untabled)).toBe(
    "refused: factory.toml: source.kind 'gitlab' needs a [gitlab] table",
  )
  const unset = parsedLines(
    "[gitlab]",
    'token_env = "UNSET_GITLAB_TOKEN"',
    'project = "acme/widgets"',
    ...SOURCE,
  )
  expect(await sourceRefusal(root, unset)).toBe(
    "refused: the environment variable UNSET_GITLAB_TOKEN, which gitlab.token_env names, is not set; export it in the shell that starts the host, then try again",
  )
})
