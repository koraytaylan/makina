/**
 * The services a company hosts itself, reached from the settings alone: a GitHub Enterprise Server
 * under `/api/v3` that serves the older REST API version, a GitLab at its own address, and a Jira
 * Data Center under a context path.
 */
import { expect, test } from "bun:test"
import { gitOk } from "../src/git.ts"
import { ENTERPRISE_SERVER_API_VERSION } from "../src/githubApi.ts"
import { deliveryService, workSourceOf } from "../src/services.ts"
import { parsedLines } from "./configRefusal.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { FAKE_GITLAB_LIMITS, withFakeGitlab } from "./fakeGitlab.ts"
import { withFakeJira } from "./fakeJira.ts"
import { remoteFixture } from "./gitRemoteFixtures.ts"
import { FAST_LIMITS, rejectionOf } from "./httpServer.ts"
import { JIRA_LIMITS, jiraOptions, TOKEN } from "./sourceJiraFixture.ts"

const TOKEN_VARIABLE = "SERVER_TOKEN"
const ENVIRONMENT = { [TOKEN_VARIABLE]: TOKEN }
const REPOSITORY = "acme/widgets"
/** Where a GitHub Enterprise Server serves its REST API. */
const ENTERPRISE_API_PATH = "/api/v3"
/** The path a Jira Data Center is often served under. */
const CONTEXT_PATH = "/jira"
const ENTERPRISE = {
  repository: REPOSITORY,
  token: TOKEN,
  apiPath: ENTERPRISE_API_PATH,
  apiVersions: [ENTERPRISE_SERVER_API_VERSION],
}
const GITHUB_SOURCE = ["[source]", 'kind = "github"', 'approve = "manual"']
const WORKFLOW = [{ id: "11", name: "Start Progress", to: "In Progress" }]

/** A repository whose `origin` is `url`; nothing ever contacts it. */
async function repositoryWithOrigin(url: string): Promise<string> {
  const { root } = await remoteFixture()
  await gitOk(root, ["remote", "add", "origin", url])
  return root
}

function github(apiUrl: string, ...more: string[]): string[] {
  return ["[github]", `token_env = "${TOKEN_VARIABLE}"`, `api_url = "${apiUrl}"`, ...more]
}

test("a GitHub Enterprise Server is read and delivered to under its API path, with the version it serves", async () => {
  await withFakeGithub(ENTERPRISE, async (fake) => {
    const host = new URL(fake.url).hostname
    const root = await repositoryWithOrigin(`git@${host}:${REPOSITORY}.git`)
    const config = parsedLines(
      ...github(fake.connection.apiUrl),
      ...GITHUB_SOURCE,
      "[delivery]",
      'kind = "pull_request"',
      'forge = "github"',
    )
    fake.addIssue({ title: "Add a flag", labels: ["makina"] })
    const inputs = { root, config, environment: ENVIRONMENT, limits: FAST_LIMITS }
    const source = await workSourceOf(inputs)
    expect((await source?.items())?.map((item) => item.title)).toEqual(["Add a flag"])
    const service = await deliveryService(inputs)
    expect(service.kind).toBe("github")
    expect(await service.forge.findRequest("makina/one")).toBeUndefined()
    expect(fake.requests.map((request) => request.path)).toEqual([
      `${ENTERPRISE_API_PATH}/repos/${REPOSITORY}/issues`,
      `${ENTERPRISE_API_PATH}/repos/${REPOSITORY}/pulls`,
    ])
    const versions = fake.requests.map((request) => request.headers.get("x-github-api-version"))
    expect(versions).toEqual([ENTERPRISE_SERVER_API_VERSION, ENTERPRISE_SERVER_API_VERSION])
  })
})

test("the API version the settings name is the one a GitHub server is asked for", async () => {
  await withFakeGithub(ENTERPRISE, async (fake) => {
    const config = parsedLines(
      ...github(
        fake.connection.apiUrl,
        `repository = "${REPOSITORY}"`,
        'api_version = "2026-03-10"',
      ),
      ...GITHUB_SOURCE,
    )
    const { root } = await remoteFixture()
    const source = await workSourceOf({
      root,
      config,
      environment: ENVIRONMENT,
      limits: FAST_LIMITS,
    })
    const error = await rejectionOf(source?.items() ?? Promise.resolve(), "a listing")
    expect((error as Error).message).toContain(
      'with 400: The version you specified in the "X-GitHub-Api-Version" request header',
    )
    expect(fake.requests[0]?.headers.get("x-github-api-version")).toBe("2026-03-10")
  })
})

test("a remote on the host of a GitHub whose API is served from that host's api subdomain is accepted for a source and for delivery, and a remote on another host is refused for both", async () => {
  const root = await repositoryWithOrigin(`git@octocorp.ghe.example:${REPOSITORY}.git`)
  const config = parsedLines(
    ...github("https://api.octocorp.ghe.example"),
    ...GITHUB_SOURCE,
    "[delivery]",
    'kind = "pull_request"',
    'forge = "github"',
  )
  const source = await workSourceOf({ root, config, environment: ENVIRONMENT })
  expect(source?.name).toBe("GitHub")
  const delivery = await deliveryService({ root, config, environment: ENVIRONMENT })
  expect(delivery.kind).toBe("github")
  const elsewhere = await repositoryWithOrigin(
    `git@api.octocorp.ghe.example.test:${REPOSITORY}.git`,
  )
  const inputs = { root: elsewhere, config, environment: ENVIRONMENT }
  const refusal =
    "refused: the remote origin is on api.octocorp.ghe.example.test, not on the GitHub that github.api_url (https://api.octocorp.ghe.example) reaches, so factory.toml must set github.repository"
  const unread = await rejectionOf(workSourceOf(inputs), "a source over another host")
  expect((unread as Error).message).toBe(refusal)
  const undelivered = await rejectionOf(deliveryService(inputs), "a delivery over another host")
  expect((undelivered as Error).message).toBe(refusal)
})

test("a GitLab a company hosts is delivered to at its own address once the forge is named", async () => {
  await withFakeGitlab({ project: "group/sub/widgets", token: TOKEN }, async (fake) => {
    const host = new URL(fake.url).hostname
    const root = await repositoryWithOrigin(`git@${host}:group/sub/widgets.git`)
    const gitlab = ["[gitlab]", `token_env = "${TOKEN_VARIABLE}"`, `api_url = "${fake.url}"`]
    const delivery = ["[delivery]", 'kind = "pull_request"']
    const inputs = { root, environment: ENVIRONMENT, limits: FAKE_GITLAB_LIMITS }
    const unnamed = await rejectionOf(
      deliveryService({ ...inputs, config: parsedLines(...gitlab, ...delivery) }),
      "a delivery without its forge",
    )
    expect((unnamed as Error).message).toBe(
      "refused: the remote origin is not on github.com, gitlab.com or Azure DevOps, so factory.toml must set delivery.forge to 'github', 'gitlab' or 'azure'",
    )
    const config = parsedLines(...gitlab, ...delivery, 'forge = "gitlab"')
    const service = await deliveryService({ ...inputs, config })
    expect(service.kind).toBe("gitlab")
    expect(await service.forge.findRequest("makina/one")).toBeUndefined()
    expect(fake.requests.map((request) => request.path)).toEqual([
      `/api/v4/projects/${encodeURIComponent("group/sub/widgets")}/merge_requests`,
    ])
  })
})

test("a Jira Data Center under a context path is searched, commented on and moved through its workflow", async () => {
  const options = { ...jiraOptions("datacenter"), contextPath: CONTEXT_PATH }
  await withFakeJira(options, async (fake) => {
    expect(fake.url).toEndWith(CONTEXT_PATH)
    fake.addIssue({ key: "ABC-1", summary: "A ticket", transitions: WORKFLOW })
    const { root } = await remoteFixture()
    const config = parsedLines(
      "[jira]",
      `site = "${fake.url}/"`,
      'deployment = "datacenter"',
      `token_env = "${TOKEN_VARIABLE}"`,
      "[source]",
      'kind = "jira"',
      'approve = "manual"',
      'jql = "project = ABC"',
      'started = "Start Progress"',
    )
    const source = await workSourceOf({
      root,
      config,
      environment: ENVIRONMENT,
      limits: JIRA_LIMITS,
    })
    const [item, ...others] = (await source?.items()) ?? []
    if (item === undefined) {
      throw new Error("the Data Center site listed no issue")
    }
    expect(others).toEqual([])
    expect(item.url).toBe(`${fake.url}/browse/ABC-1`)
    await source?.comment(item, "Planning started.")
    await source?.mark(item, "started")
    expect(fake.issue("ABC-1").comments).toHaveLength(1)
    expect(fake.issue("ABC-1").status).toBe("In Progress")
    // The fake serves nothing outside its context path, so every request kept it.
    expect(fake.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "GET /rest/api/2/search",
      "POST /rest/api/2/issue/ABC-1/comment",
      "GET /rest/api/2/issue/ABC-1/transitions",
      "POST /rest/api/2/issue/ABC-1/transitions",
    ])
  })
})

test("a Jira site under a context path serves nothing to a request that leaves the path out", async () => {
  const options = { ...jiraOptions("datacenter"), contextPath: CONTEXT_PATH }
  await withFakeJira(options, async (fake) => {
    const { root } = await remoteFixture()
    const config = parsedLines(
      "[jira]",
      `site = "${new URL(fake.url).origin}"`,
      'deployment = "datacenter"',
      `token_env = "${TOKEN_VARIABLE}"`,
      "[source]",
      'kind = "jira"',
      'approve = "manual"',
      'jql = "project = ABC"',
    )
    const source = await workSourceOf({
      root,
      config,
      environment: ENVIRONMENT,
      limits: JIRA_LIMITS,
    })
    const error = await rejectionOf(source?.items() ?? Promise.resolve(), "a listing")
    expect((error as Error).message).toStartWith("Jira refused GET /rest/api/2/search with 404")
  })
})

test("a source without a repository is refused over a github.com or gitlab.com remote when its API is a company's server, and asks it nothing", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("git@github.com:acme/widgets.git")
    const config = parsedLines(
      ...github(fake.url),
      "[source]",
      'kind = "github"',
      'approve = "manual"',
    )
    const error = await rejectionOf(
      workSourceOf({ root, config, environment: ENVIRONMENT, limits: FAST_LIMITS }),
      "source",
    )
    expect((error as Error).message).toBe(
      `refused: the remote origin is on github.com, not on the GitHub that github.api_url (${fake.url}) reaches, so factory.toml must set github.repository`,
    )
    expect(fake.requests).toEqual([])
  })
  await withFakeGitlab({ project: "group/name", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("https://gitlab.com/group/name.git")
    const config = parsedLines(
      "[gitlab]",
      `token_env = "${TOKEN_VARIABLE}"`,
      `api_url = "${fake.url}"`,
      "[source]",
      'kind = "gitlab"',
      'approve = "manual"',
    )
    const error = await rejectionOf(
      workSourceOf({ root, config, environment: ENVIRONMENT, limits: FAKE_GITLAB_LIMITS }),
      "source",
    )
    expect((error as Error).message).toBe(
      `refused: the remote origin is on gitlab.com, not on the GitLab that gitlab.api_url (${fake.url}) reaches, so factory.toml must set gitlab.project`,
    )
    expect(fake.requests).toEqual([])
  })
})

test("a delivery without a repository is refused over a github.com or gitlab.com remote when its API is a company's server, and asks it nothing", async () => {
  const delivery = ["[delivery]", 'kind = "pull_request"']
  await withFakeGithub({ repository: REPOSITORY, token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin(`git@github.com:${REPOSITORY}.git`)
    const config = parsedLines(...github(fake.url), ...delivery)
    const error = await rejectionOf(
      deliveryService({ root, config, environment: ENVIRONMENT, limits: FAST_LIMITS }),
      "delivery",
    )
    expect((error as Error).message).toBe(
      `refused: the remote origin is on github.com, not on the GitHub that github.api_url (${fake.url}) reaches, so factory.toml must set github.repository`,
    )
    expect(fake.requests).toEqual([])
  })
  await withFakeGitlab({ project: "group/name", token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("https://gitlab.com/group/name.git")
    const gitlab = ["[gitlab]", `token_env = "${TOKEN_VARIABLE}"`, `api_url = "${fake.url}"`]
    const config = parsedLines(...gitlab, ...delivery)
    const error = await rejectionOf(
      deliveryService({ root, config, environment: ENVIRONMENT, limits: FAKE_GITLAB_LIMITS }),
      "delivery",
    )
    expect((error as Error).message).toBe(
      `refused: the remote origin is on gitlab.com, not on the GitLab that gitlab.api_url (${fake.url}) reaches, so factory.toml must set gitlab.project`,
    )
    expect(fake.requests).toEqual([])
  })
})
