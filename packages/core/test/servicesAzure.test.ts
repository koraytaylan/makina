import { expect, test } from "bun:test"
import { gitOk } from "../src/git.ts"
import { deliveryService, workSourceOf } from "../src/services.ts"
import type { FactoryConfig } from "../src/types.ts"
import { parsedLines } from "./configRefusal.ts"
import { FAKE_AZURE_BOARDS_LIMITS, withFakeAzureBoards } from "./fakeAzureBoards.ts"
import { FAKE_AZURE_LIMITS, withFakeAzureRepos } from "./fakeAzureRepos.ts"
import { remoteFixture } from "./gitRemoteFixtures.ts"
import { rejectionOf } from "./httpServer.ts"

const TOKEN = "test-token"
const TOKEN_VARIABLE = "AZURE_DEVOPS_TOKEN"
const ENVIRONMENT = { [TOKEN_VARIABLE]: TOKEN }
const PROJECT = "Web Shop"
const REPOSITORY = "site"
const PULL_REQUEST = ["[delivery]", 'kind = "pull_request"']
const SOURCE = ["[source]", 'kind = "azure"', 'approve = "manual"']
const AZURE_REMOTE = "git@ssh.dev.azure.com:v3/contoso/Web%20Shop/site"

/** A repository whose `origin` is `url`; nothing ever contacts it. */
async function repositoryWithOrigin(url: string): Promise<string> {
  const { root } = await remoteFixture()
  await gitOk(root, ["remote", "add", "origin", url])
  return root
}

function azure(...more: string[]): string[] {
  return ["[azure]", `token_env = "${TOKEN_VARIABLE}"`, ...more]
}

async function deliveryRefusal(root: string, config: FactoryConfig): Promise<string> {
  const error = await rejectionOf(
    deliveryService({ root, config, environment: ENVIRONMENT }),
    "delivery",
  )
  return (error as Error).message
}

async function sourceRefusal(root: string, config: FactoryConfig): Promise<string> {
  const error = await rejectionOf(
    workSourceOf({ root, config, environment: ENVIRONMENT }),
    "source",
  )
  return (error as Error).message
}

test("a remote on Azure DevOps delivers through the collection, project and repository the settings name", async () => {
  await withFakeAzureRepos(
    { project: PROJECT, repository: REPOSITORY, token: TOKEN },
    async (fake) => {
      const root = await repositoryWithOrigin(AZURE_REMOTE)
      const config = parsedLines(
        ...azure(
          `api_url = "${fake.connection.apiUrl}"`,
          `project = "${PROJECT}"`,
          `repository = "${REPOSITORY}"`,
        ),
        ...PULL_REQUEST,
      )
      const service = await deliveryService({
        root,
        config,
        environment: ENVIRONMENT,
        limits: FAKE_AZURE_LIMITS,
      })
      expect(service.kind).toBe("azure")
      expect(service.forge.name).toBe("Azure DevOps")
      expect(service.pushUrl).toBe(AZURE_REMOTE)
      expect(await service.forge.findRequest("makina/one")).toBeUndefined()
      expect(fake.requests).toHaveLength(1)
    },
  )
})

test("an Azure delivery binds the collection, project and repository whether inferred or explicit", async () => {
  const root = await repositoryWithOrigin(AZURE_REMOTE)
  const target = async (...lines: string[]) =>
    (
      await deliveryService({
        root,
        config: parsedLines(...azure(...lines), ...PULL_REQUEST),
        environment: ENVIRONMENT,
      })
    ).destination
  const destination = await target()
  expect(await target(`project = "${PROJECT}"`, `repository = "${REPOSITORY}"`)).toBe(destination)
  expect(await target('project = "Another"')).not.toBe(destination)
  expect(await target('repository = "other"')).not.toBe(destination)
  expect(
    await target(
      'api_url = "https://dev.azure.com/another"',
      `project = "${PROJECT}"`,
      `repository = "${REPOSITORY}"`,
    ),
  ).not.toBe(destination)
})

test("an Azure DevOps delivery is refused without its table, a location or a token", async () => {
  const root = await repositoryWithOrigin(AZURE_REMOTE)
  const named = [...PULL_REQUEST, 'forge = "azure"']
  const { azure: _table, ...untabled } = parsedLines(...azure(), ...named)
  expect(await deliveryRefusal(root, untabled)).toBe(
    "refused: the remote origin is on Azure DevOps, but factory.toml has no [azure] table to reach it with",
  )
  const server = await repositoryWithOrigin("https://tfs.example.com/tfs/Collection/Web/_git/site")
  expect(await deliveryRefusal(server, parsedLines(...azure(), ...named))).toBe(
    "refused: the remote origin is not an Azure DevOps Services address that names the location, so factory.toml must set azure.api_url, azure.project, azure.repository",
  )
  const unset = await rejectionOf(
    deliveryService({ root, config: parsedLines(...azure(), ...PULL_REQUEST), environment: {} }),
    "token",
  )
  expect((unset as Error).message).toContain(
    `the environment variable ${TOKEN_VARIABLE}, which azure.token_env names, is not set`,
  )
})

test("a remote on Azure DevOps Services supplies the location the settings leave out", async () => {
  const root = await repositoryWithOrigin(
    "https://contoso@dev.azure.com/contoso/Web%20Shop/_git/site",
  )
  const service = await deliveryService({
    root,
    config: parsedLines(...azure(), ...PULL_REQUEST),
    environment: ENVIRONMENT,
  })
  expect(service.kind).toBe("azure")
  const source = await workSourceOf({
    root,
    config: parsedLines(...azure(), ...SOURCE),
    environment: ENVIRONMENT,
  })
  expect(source?.name).toBe("Azure DevOps")
})

test("an Azure Boards source reads the project its settings name, whatever the remote is", async () => {
  await withFakeAzureBoards({ project: PROJECT, token: TOKEN }, async (fake) => {
    const root = await repositoryWithOrigin("git@github.com:other/mirror.git")
    fake.addWorkItem({ title: "Add a flag", tags: ["makina"] })
    const config = parsedLines(
      ...azure(`api_url = "${fake.connection.apiUrl}"`, `project = "${PROJECT}"`),
      ...SOURCE,
    )
    const source = await workSourceOf({
      root,
      config,
      environment: ENVIRONMENT,
      limits: FAKE_AZURE_BOARDS_LIMITS,
    })
    expect((await source?.items())?.map((item) => item.title)).toEqual(["Add a flag"])
    expect(fake.requests[0]?.path).toContain(`/${encodeURIComponent(PROJECT)}/_apis/wit/wiql`)
  })
})

test("an Azure Boards source is refused without its table, a location or a token", async () => {
  const github = await repositoryWithOrigin("git@github.com:acme/widgets.git")
  const untabled: FactoryConfig = {
    ...parsedLines(),
    source: { kind: "azure", approve: "manual", labels: ["makina"] },
  }
  expect(await sourceRefusal(github, untabled)).toBe(
    "refused: factory.toml: source.kind 'azure' needs a [azure] table",
  )
  expect(await sourceRefusal(github, parsedLines(...azure(), ...SOURCE))).toBe(
    "refused: the remote origin is not an Azure DevOps Services address that names the location, so factory.toml must set azure.api_url, azure.project",
  )
  const named = parsedLines(
    ...azure('api_url = "https://dev.azure.com/contoso"', `project = "${PROJECT}"`),
    ...SOURCE,
  )
  const unset = await rejectionOf(
    workSourceOf({ root: github, config: named, environment: {} }),
    "token",
  )
  expect((unset as Error).message).toContain(
    `the environment variable ${TOKEN_VARIABLE}, which azure.token_env names, is not set`,
  )
})

test("azurePlace matches azure.api_url case-insensitively against a dev.azure.com remote", async () => {
  const root = await repositoryWithOrigin(
    "https://contoso@dev.azure.com/contoso/Web%20Shop/_git/site",
  )
  const service = await deliveryService({
    root,
    config: parsedLines(...azure('api_url = "https://DEV.AZURE.COM/Contoso"'), ...PULL_REQUEST),
    environment: ENVIRONMENT,
  })
  expect(service.kind).toBe("azure")
})
