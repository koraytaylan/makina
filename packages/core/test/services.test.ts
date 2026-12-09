import { expect, test } from "bun:test"
import { gitOk } from "../src/git.ts"
import { deliveryService, workSourceOf } from "../src/services.ts"
import type { FactoryConfig } from "../src/types.ts"
import { parsedLines } from "./configRefusal.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { FAKE_GITLAB_LIMITS, withFakeGitlab } from "./fakeGitlab.ts"
import { withFakeJira } from "./fakeJira.ts"
import { remoteFixture } from "./gitRemoteFixtures.ts"
import { FAST_LIMITS, rejectionOf } from "./httpServer.ts"
import { EMAIL, JIRA_LIMITS, jiraOptions, TOKEN } from "./sourceJiraFixture.ts"

const TOKEN_VARIABLE = "FORGE_TOKEN"
const EMAIL_VARIABLE = "JIRA_EMAIL"
const ENVIRONMENT = { [TOKEN_VARIABLE]: TOKEN, [EMAIL_VARIABLE]: EMAIL }
const PULL_REQUEST = ["[delivery]", 'kind = "pull_request"']

/** A repository whose `origin` is `url`; nothing ever contacts it. */
async function repositoryWithOrigin(url: string): Promise<string> {
  const { root } = await remoteFixture()
  await gitOk(root, ["remote", "add", "origin", url])
  return root
}

function github(apiUrl: string, ...more: string[]): string[] {
  return ["[github]", 'token_env = "FORGE_TOKEN"', `api_url = "${apiUrl}"`, ...more]
}

function gitlab(apiUrl: string, ...more: string[]): string[] {
  return ["[gitlab]", 'token_env = "FORGE_TOKEN"', `api_url = "${apiUrl}"`, ...more]
}

async function deliveryRefusal(root: string, config: FactoryConfig): Promise<string> {
  const error = await rejectionOf(
    deliveryService({ root, config, environment: ENVIRONMENT }),
    "delivery",
  )
  return (error as Error).message
}

test("a remote on the GitHub its API serves delivers to the repository its URL names, with the token its variable holds", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (fake) => {
    const url = `git@${new URL(fake.url).hostname}:acme/widgets.git`
    const root = await repositoryWithOrigin(url)
    const config = parsedLines(...github(fake.url), ...PULL_REQUEST, 'forge = "github"')
    const service = await deliveryService({
      root,
      config,
      environment: ENVIRONMENT,
      limits: FAST_LIMITS,
    })
    expect(service.kind).toBe("github")
    expect(service.pushUrl).toBe(url)
    expect(service.fetchUrl).toBe(url)
    expect(await service.forge.findRequest("makina/one")).toBeUndefined()
    expect(fake.requests.map((request) => request.path)).toEqual(["/repos/acme/widgets/pulls"])
  })
})

test("a github.com or gitlab.com remote tells its forge, which is asked nothing to tell it", async () => {
  const onGithub = await repositoryWithOrigin("git@github.com:acme/widgets.git")
  const toGithub = await deliveryService({
    root: onGithub,
    config: parsedLines("[github]", `token_env = "${TOKEN_VARIABLE}"`, ...PULL_REQUEST),
    environment: ENVIRONMENT,
  })
  expect(toGithub.kind).toBe("github")
  expect(toGithub.pushUrl).toBe("git@github.com:acme/widgets.git")
  expect(toGithub.fetchUrl).toBe("git@github.com:acme/widgets.git")
  const onGitlab = await repositoryWithOrigin("https://gitlab.com/group/sub/name.git")
  const toGitlab = await deliveryService({
    root: onGitlab,
    config: parsedLines("[gitlab]", `token_env = "${TOKEN_VARIABLE}"`, ...PULL_REQUEST),
    environment: ENVIRONMENT,
  })
  expect(toGitlab.kind).toBe("gitlab")
  expect(toGitlab.forge.requestNoun).toBe("merge request")
})

test("a remote on the GitLab its API serves delivers to the nested project its URL names", async () => {
  await withFakeGitlab({ project: "group/sub/name", token: TOKEN }, async (fake) => {
    const host = new URL(fake.url).hostname
    const root = await repositoryWithOrigin(`https://${host}/group/sub/name.git`)
    const config = parsedLines(...gitlab(fake.url), ...PULL_REQUEST, 'forge = "gitlab"')
    const service = await deliveryService({
      root,
      config,
      environment: ENVIRONMENT,
      limits: FAKE_GITLAB_LIMITS,
    })
    expect(service.kind).toBe("gitlab")
    expect(service.forge.requestNoun).toBe("merge request")
    expect(await service.forge.findRequest("makina/one")).toBeUndefined()
    expect(fake.requests).toHaveLength(1)
  })
})

test("a named forge and repository deliver over a remote that names no hosted repository", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (fake) => {
    const { root, remote } = await remoteFixture()
    await gitOk(root, ["remote", "add", "upstream", remote])
    const config = parsedLines(
      ...github(fake.url, 'repository = "acme/widgets"'),
      ...PULL_REQUEST,
      'forge = "github"',
      'remote = "upstream"',
    )
    const service = await deliveryService({
      root,
      config,
      environment: ENVIRONMENT,
      limits: FAST_LIMITS,
    })
    expect(service.pushUrl).toBe(remote)
    expect(await service.forge.findRequest("makina/one")).toBeUndefined()
  })
})

test("delivery is refused when it is local, its remote is missing or its forge cannot be told", async () => {
  const { root } = await remoteFixture()
  const hosted = await repositoryWithOrigin("git@code.example.test:acme/widgets.git")
  const onGitlab = await repositoryWithOrigin("git@gitlab.com:acme/widgets.git")
  const local = parsedLines()
  const viaGithub = parsedLines(...github("https://api.github.com"), ...PULL_REQUEST)
  expect(await deliveryRefusal(root, local)).toBe(
    'refused: factory.toml sets no [delivery] with kind = "pull_request"',
  )
  expect(await deliveryRefusal(root, viaGithub)).toBe(
    `refused: the repository at ${root} has no remote named origin`,
  )
  expect(await deliveryRefusal(hosted, viaGithub)).toBe(
    "refused: the remote origin is not on github.com, gitlab.com or Azure DevOps, so factory.toml must set delivery.forge to 'github', 'gitlab' or 'azure'",
  )
  expect(await deliveryRefusal(onGitlab, viaGithub)).toBe(
    "refused: the remote origin is on GitLab, but factory.toml has no [gitlab] table to reach it with",
  )
})

test("delivery is refused when the repository cannot be told or the token's variable is unset", async () => {
  const { root, remote } = await remoteFixture()
  await gitOk(root, ["remote", "add", "origin", remote])
  const hosted = await repositoryWithOrigin("git@github.com:acme/widgets.git")
  const named = [...PULL_REQUEST, 'forge = "gitlab"']
  const config = parsedLines(...gitlab("https://gitlab.com/api/v4"), ...named)
  expect(await deliveryRefusal(root, config)).toBe(
    "refused: the remote origin names no hosted repository, so factory.toml must set gitlab.project",
  )
  const unset = parsedLines(
    "[github]",
    'token_env = "UNSET_FORGE_TOKEN"',
    ...PULL_REQUEST,
    'forge = "github"',
  )
  expect(await deliveryRefusal(hosted, unset)).toBe(
    "refused: the environment variable UNSET_FORGE_TOKEN, which github.token_env names, is not set; export it in the shell that starts the host, then try again",
  )
})

test("a remote on a known forge is refused without that forge's table, and a source without its service's", async () => {
  const onGithub = await repositoryWithOrigin("git@github.com:acme/widgets.git")
  const viaGitlab = parsedLines(...gitlab("https://gitlab.com/api/v4"), ...PULL_REQUEST)
  expect(await deliveryRefusal(onGithub, viaGitlab)).toBe(
    "refused: the remote origin is on GitHub, but factory.toml has no [github] table to reach it with",
  )
  const tracked: FactoryConfig[] = [
    { ...parsedLines(), source: { kind: "github", approve: "manual", labels: ["makina"] } },
    { ...parsedLines(), source: { kind: "jira", approve: "manual", jql: "project = ABC" } },
  ]
  const refusals = await Promise.all(
    tracked.map(async (config) => {
      const error = await rejectionOf(
        workSourceOf({ root: onGithub, config, environment: ENVIRONMENT }),
        "source",
      )
      return (error as Error).message
    }),
  )
  expect(refusals).toEqual([
    "refused: factory.toml: source.kind 'github' needs a [github] table",
    "refused: factory.toml: source.kind 'jira' needs a [jira] table",
  ])
})

test("the plan records are no tracker", async () => {
  const { root } = await remoteFixture()
  expect(await workSourceOf({ root, config: parsedLines(), environment: {} })).toBeUndefined()
})

test("a GitHub source reads the repository of a remote on the GitHub its API URL reaches", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (fake) => {
    const enterprise = new URL(fake.url).hostname
    const root = await repositoryWithOrigin(`ssh://git@${enterprise}/acme/widgets.git`)
    const config = parsedLines(
      ...github(fake.url),
      "[source]",
      'kind = "github"',
      'approve = "manual"',
    )
    fake.addIssue({ title: "Add a flag", labels: ["makina"] })
    const source = await workSourceOf({
      root,
      config,
      environment: ENVIRONMENT,
      limits: FAST_LIMITS,
    })
    expect((await source?.items())?.map((item) => item.title)).toEqual(["Add a flag"])
  })
})

test("a GitHub source reads the repository its settings name, whatever the remote is", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("git@gitlab.com:other/mirror.git")
    const config = parsedLines(
      ...github(fake.url, 'repository = "acme/widgets"'),
      "[source]",
      'kind = "github"',
      'approve = "manual"',
    )
    const source = await workSourceOf({
      root,
      config,
      environment: ENVIRONMENT,
      limits: FAST_LIMITS,
    })
    expect(await source?.items()).toEqual([])
    expect(fake.requests.map((request) => request.path)).toEqual(["/repos/acme/widgets/issues"])
  })
})

test("a GitHub source without a repository is refused over a remote on another service", async () => {
  const root = await repositoryWithOrigin("git@gitlab.com:acme/widgets.git")
  const config = parsedLines(
    ...github("https://api.github.com"),
    "[source]",
    'kind = "github"',
    'approve = "manual"',
  )
  const error = await rejectionOf(
    workSourceOf({ root, config, environment: ENVIRONMENT }),
    "source",
  )
  expect((error as Error).message).toBe(
    "refused: the remote origin is on gitlab.com, not on the GitHub that github.api_url (https://api.github.com) reaches, so factory.toml must set github.repository",
  )
})

test("a delivery whose forge is named is refused without a repository over a remote on another service", async () => {
  const root = await repositoryWithOrigin("git@gitlab.com:acme/widgets.git")
  const config = parsedLines(
    ...github("https://api.github.com"),
    ...PULL_REQUEST,
    'forge = "github"',
  )
  expect(await deliveryRefusal(root, config)).toBe(
    "refused: the remote origin is on gitlab.com, not on the GitHub that github.api_url (https://api.github.com) reaches, so factory.toml must set github.repository",
  )
})

test("a Jira source signs in as each deployment does, and names an unset variable", async () => {
  const { root } = await remoteFixture()
  const source = ["[source]", 'kind = "jira"', 'approve = "automatic"', 'jql = "project = ABC"']
  await withFakeJira(jiraOptions("cloud"), async (fake) => {
    fake.addIssue({ key: "ABC-1", summary: "Cloud ticket" })
    const cloud = ["[jira]", `site = "${fake.url}"`, 'token_env = "FORGE_TOKEN"']
    const config = parsedLines(...cloud, 'email_env = "JIRA_EMAIL"', ...source)
    const jira = await workSourceOf({
      root,
      config,
      environment: ENVIRONMENT,
      limits: JIRA_LIMITS,
    })
    expect((await jira?.items())?.map((item) => item.key)).toEqual(["ABC-1"])
    const error = await rejectionOf(
      workSourceOf({ root, config, environment: { [TOKEN_VARIABLE]: TOKEN } }),
      "email",
    )
    expect((error as Error).message).toStartWith(
      "refused: the environment variable JIRA_EMAIL, which jira.email_env names, is not set",
    )
  })
  await withFakeJira(jiraOptions("datacenter"), async (fake) => {
    fake.addIssue({ key: "ABC-2", summary: "Data Center ticket" })
    const config = parsedLines(
      "[jira]",
      `site = "${fake.url}"`,
      'deployment = "datacenter"',
      'token_env = "FORGE_TOKEN"',
      ...source,
    )
    const jira = await workSourceOf({
      root,
      config,
      environment: ENVIRONMENT,
      limits: JIRA_LIMITS,
    })
    expect((await jira?.items())?.map((item) => item.key)).toEqual(["ABC-2"])
  })
})
