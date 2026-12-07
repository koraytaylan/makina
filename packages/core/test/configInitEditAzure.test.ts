/** The `/makina-init` settings edit for Azure DevOps: as a source, as a delivery, and what each combination of flags refuses. */
import { expect, test } from "bun:test"
import type { InitSettingsContext } from "../src/configInitDelivery.ts"
import { editedInitSettings } from "../src/configInitEdit.ts"

const JIRA_QUERY = 'project = ABC AND labels = "makina"'

const JIRA_CLOUD = {
  source: "jira",
  approve: "manual",
  site: "https://example.atlassian.net",
  "email-env": "JIRA_EMAIL",
  "token-env": "JIRA_TOKEN",
  jql: JIRA_QUERY,
}

/** What editing refused with, or undefined when it was accepted. */
function refusal(
  answers: Record<string, string>,
  text = "",
  context: InitSettingsContext = {},
): string | undefined {
  try {
    editedInitSettings(text, answers, context)
  } catch (error) {
    return (error as Error).message
  }
  return undefined
}

const AZURE_SOURCE = {
  source: "azure",
  approve: "manual",
  "token-env": "AZURE_DEVOPS_TOKEN",
  labels: "makina, ready",
}

test("an Azure DevOps source on a hosted remote writes only its token, tags and the states it moves items to", () => {
  const { text, config } = editedInitSettings("", {
    ...AZURE_SOURCE,
    assignee: "ada@example.com",
    milestone: "Project\\Sprint 1",
    started: "Active",
    done: "Closed",
  })
  expect(text).toContain("[azure]")
  expect(config.azure).toEqual({ tokenEnv: "AZURE_DEVOPS_TOKEN", reviewers: [] })
  expect(config.source).toEqual({
    kind: "azure",
    approve: "manual",
    labels: ["makina", "ready"],
    assignee: "ada@example.com",
    milestone: "Project\\Sprint 1",
    started: "Active",
    done: "Closed",
  })
  expect(
    editedInitSettings(text, {
      ...AZURE_SOURCE,
      assignee: "ada@example.com",
      milestone: "Project\\Sprint 1",
      started: "Active",
      done: "Closed",
    }).text,
  ).toBe(text)
})

test("an Azure DevOps source and its delivery share one table that names the location and the reviewers", () => {
  const { config } = editedInitSettings("", {
    ...AZURE_SOURCE,
    "api-url": "https://azure.example.com/tfs/Collection",
    project: "Project",
    repository: "Repo",
    reviewers: "ada@example.com, grace@example.com",
    delivery: "pull_request",
  })
  expect(config.azure).toEqual({
    tokenEnv: "AZURE_DEVOPS_TOKEN",
    apiUrl: "https://azure.example.com/tfs/Collection",
    project: "Project",
    repository: "Repo",
    reviewers: ["ada@example.com", "grace@example.com"],
  })
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "azure" })
})

test("a Jira source delivering to Azure DevOps writes the Azure table from its own token variable and reviewers", () => {
  const { config } = editedInitSettings("", {
    ...JIRA_CLOUD,
    delivery: "pull_request",
    forge: "azure",
    "forge-token-env": "AZURE_DEVOPS_TOKEN",
    "api-url": "https://dev.azure.com/org",
    project: "Project",
    repository: "Repo",
    reviewers: "ada@example.com",
  })
  expect(config.azure).toEqual({
    tokenEnv: "AZURE_DEVOPS_TOKEN",
    apiUrl: "https://dev.azure.com/org",
    project: "Project",
    repository: "Repo",
    reviewers: ["ada@example.com"],
  })
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "azure" })
})

test("the forge of a delivery is Azure DevOps when the remote's host is, with the table the file has", () => {
  const { config } = editedInitSettings(
    "[azure]\ntoken_env = 'AZURE_DEVOPS_TOKEN'\n",
    { delivery: "pull_request" },
    { remoteForge: "azure" },
  )
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "azure" })
  expect(config.azure?.reviewers).toEqual([])
})

test("Azure DevOps answers that are missing, misplaced or malformed are refused naming their flag", () => {
  expect(refusal({ source: "azure", approve: "manual" })).toContain("--token-env is needed")
  expect(refusal({ ...AZURE_SOURCE, jql: "x" })).toContain(
    "--jql does not apply to an azure source",
  )
  expect(refusal({ ...AZURE_SOURCE, site: "https://x.example" })).toContain(
    "--site does not apply to an azure source",
  )
  expect(
    refusal({ source: "github", approve: "manual", "token-env": "T", started: "Active" }),
  ).toContain("--started does not apply to a github source")
  expect(
    refusal({ source: "gitlab", approve: "manual", "token-env": "T", reviewers: "a@b.c" }),
  ).toContain("--reviewers does not apply to a gitlab source")
  expect(refusal({ ...JIRA_CLOUD, reviewers: "a@b.c" })).toContain(
    "--reviewers does not apply to a jira source",
  )
  expect(refusal({ ...JIRA_CLOUD, delivery: "local", project: "P" })).toContain(
    "--project does not apply to a jira source",
  )
  expect(refusal({ ...AZURE_SOURCE, "api-url": "http://insecure.example/tfs/C" })).toContain(
    "https",
  )
  expect(refusal({ ...AZURE_SOURCE, project: "a/b" })).toContain("azure.project")
  expect(refusal({ ...AZURE_SOURCE, repository: " Repo" })).toContain("azure.repository")
  expect(refusal({ ...AZURE_SOURCE, started: "" })).toContain("source.started")
})

test("a delivery to Azure DevOps needs a token variable, and names it only where no azure source does", () => {
  expect(refusal({ delivery: "pull_request", forge: "azure" })).toContain(
    "--forge-token-env is needed to deliver to azure",
  )
  const table = "[azure]\ntoken_env = 'T'\n"
  expect(
    refusal({ delivery: "pull_request", forge: "azure", reviewers: "a@b.c" }, table),
  ).toContain("--forge-token-env is needed to deliver to azure, whose table")
  expect(refusal({ ...AZURE_SOURCE, delivery: "pull_request", "forge-token-env": "U" })).toContain(
    "--forge-token-env does not apply: the azure source's token is used",
  )
  expect(refusal({ ...JIRA_CLOUD, delivery: "pull_request" })).toContain("--forge")
  expect(refusal({ delivery: "pull_request", forge: "bitbucket" })).toContain(
    '--forge must be github, gitlab or azure, not "bitbucket"',
  )
  expect(refusal({ source: "svn" })).toContain(
    "--source must be plans, github, gitlab, azure or jira",
  )
})

test("an Azure DevOps table the file writes another way is refused rather than rewritten", () => {
  expect(refusal(AZURE_SOURCE, "azure = { token_env = 'T' }\n")).toContain("[azure] table")
})

test("a GitHub source delivering to Azure DevOps keeps its own address and takes only the reviewers for Azure", () => {
  const github = {
    source: "github",
    approve: "manual",
    "token-env": "GITHUB_TOKEN",
    "api-url": "https://github.example.com/api/v3",
    repository: "acme/widgets",
    delivery: "pull_request",
    forge: "azure",
    "forge-token-env": "AZURE_DEVOPS_TOKEN",
    reviewers: "ada@example.com",
  }
  const { config } = editedInitSettings("", github)
  expect(config.github).toMatchObject({
    apiUrl: "https://github.example.com/api/v3",
    repository: "acme/widgets",
  })
  expect(config.azure).toEqual({ tokenEnv: "AZURE_DEVOPS_TOKEN", reviewers: ["ada@example.com"] })
  expect(refusal({ ...github, project: "Project" })).toContain(
    "--project does not apply to a github source",
  )
})
