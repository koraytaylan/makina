/** The wizard's questions about Azure DevOps: its work items, its pull requests and who reviews them. */
import { expect, test } from "bun:test"
import { editedInitSettings } from "../src/configInitEdit.ts"
import { runInitWizard } from "../src/initWizard.ts"
import { dialogViolations, SIGNAL, scripted } from "./initWizardFixture.ts"

/** How often a refused typed answer is asked again before the wizard gives up. */
const ATTEMPTS = 3

test("Azure Boards work items delivered as pull requests on a hosted remote ask nothing about the location", async () => {
  const { ask, asked } = scripted([
    ["Source", "Jira issues or Azure Boards work items"],
    ["Tracker", "Azure Boards work items"],
    ["Server", "dev.azure.com (the hosted service)"],
    ["Token", "AZURE_DEVOPS_TOKEN"],
    ["Work items", "makina"],
    ["Approval", "No one: work starts once an item is read"],
    ["Delivery", "Open a pull request on Azure DevOps"],
    ["Reviewers", "Nobody yet, I will add them later"],
    ["Draft", "Ready for review"],
    ["Concurrency", "1"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL, { remoteForge: "azure" })
  expect(answers).toEqual(
    Object.fromEntries([
      ["source", "azure"],
      ["token-env", "AZURE_DEVOPS_TOKEN"],
      ["labels", "makina"],
      ["approve", "automatic"],
      ["delivery", "pull_request"],
      ["forge", "azure"],
      ["draft", "false"],
      ["concurrency", "1"],
    ]),
  )
  expect(dialogViolations(asked)).toEqual([])
  expect(asked.map((question) => question.header)).not.toContain("Collection")
  const { config } = editedInitSettings("", answers ?? {}, { remoteForge: "azure" })
  expect(config.azure).toEqual({ tokenEnv: "AZURE_DEVOPS_TOKEN", reviewers: [] })
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "azure" })
})

test("an Azure DevOps Server asks for its collection, project and repository, and who reviews", async () => {
  const { ask, asked } = scripted([
    ["Source", "Jira issues or Azure Boards work items"],
    ["Tracker", "Azure Boards work items"],
    ["Server", "An Azure DevOps Server my company hosts"],
    ["Collection", "https://azure.example.com/tfs/Collection"],
    ["Project", "Project"],
    ["Token", "MAKINA_AZURE_DEVOPS_TOKEN"],
    ["Work items", "makina, ready-for-makina"],
    ["Approval", "A person, with /makina-approve"],
    ["Delivery", "Open a pull request on Azure DevOps"],
    ["Repository", "Repo"],
    ["Reviewers", "ada@example.com, grace@example.com"],
    ["Draft", "As a draft"],
    ["Concurrency", "1"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL, { remoteForge: "github" })
  expect(answers).toMatchObject({
    source: "azure",
    "api-url": "https://azure.example.com/tfs/Collection",
    project: "Project",
    repository: "Repo",
    reviewers: "ada@example.com, grace@example.com",
    labels: "makina, ready-for-makina",
    forge: "azure",
  })
  expect(answers?.["forge-token-env"]).toBeUndefined()
  expect(dialogViolations(asked)).toEqual([])
  const { config } = editedInitSettings("", answers ?? {})
  expect(config.azure).toEqual({
    tokenEnv: "MAKINA_AZURE_DEVOPS_TOKEN",
    apiUrl: "https://azure.example.com/tfs/Collection",
    project: "Project",
    repository: "Repo",
    reviewers: ["ada@example.com", "grace@example.com"],
  })
})

test("plans in the repository delivered to Azure DevOps asks for the token, the location and the reviewers", async () => {
  const { ask, asked } = scripted([
    ["Source", "Plans written in this repository"],
    ["Delivery", "Open a pull request on Azure DevOps"],
    ["Token", "AZURE_DEVOPS_TOKEN"],
    ["Server", "dev.azure.com (the hosted service)"],
    ["Collection", "https://dev.azure.com/org"],
    ["Project", "Project"],
    ["Repository", "Repo"],
    ["Reviewers", "Nobody yet, I will add them later"],
    ["Draft", "Ready for review"],
    ["Concurrency", "1"],
    ["Guide", "No, commit nothing"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL, { remoteForge: "github" })
  expect(answers).toMatchObject({
    source: "plans",
    forge: "azure",
    "forge-token-env": "AZURE_DEVOPS_TOKEN",
    "api-url": "https://dev.azure.com/org",
    project: "Project",
    repository: "Repo",
  })
  expect(answers?.reviewers).toBeUndefined()
  expect(dialogViolations(asked)).toEqual([])
  const { config } = editedInitSettings("", answers ?? {}, { remoteForge: "github" })
  expect(config.github).toBeUndefined()
  expect(config.azure?.apiUrl).toBe("https://dev.azure.com/org")
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "azure" })
})

test("an Azure DevOps answer that cannot be a setting is asked again with the reason, then given up on", async () => {
  const { ask, asked } = scripted([
    ["Source", "Jira issues or Azure Boards work items"],
    ["Tracker", "Azure Boards work items"],
    ["Server", "dev.azure.com (the hosted service)"],
    ["Collection", "http://dev.azure.com/org"],
    ["Collection", "https://dev.azure.com/org"],
    ["Project", "a/b"],
    ["Project", " padded"],
    ["Project", "Project"],
    ["Token", "AZURE_DEVOPS_TOKEN"],
    ["Work items", "makina"],
    ["Approval", "A person, with /makina-approve"],
    ["Delivery", "Open a pull request on Azure DevOps"],
    ["Repository", "a/b"],
    ["Repository", "a/b"],
    ["Repository", "a/b"],
  ])
  expect(await runInitWizard(ask, SIGNAL, { remoteForge: "github" })).toBeUndefined()
  const collections = asked.filter((question) => question.header === "Collection")
  expect(collections[1]?.question).toContain("https")
  const projects = asked.filter((question) => question.header === "Project")
  expect(projects[1]?.question).toContain("A name takes no slash and no surrounding spaces")
  expect(asked.filter((question) => question.header === "Repository")).toHaveLength(ATTEMPTS)
})

test("naming reviewers without typing them is asked again", async () => {
  const { ask, asked } = scripted([
    ["Source", "Jira issues or Azure Boards work items"],
    ["Tracker", "Azure Boards work items"],
    ["Server", "dev.azure.com (the hosted service)"],
    ["Token", "AZURE_DEVOPS_TOKEN"],
    ["Work items", "makina"],
    ["Approval", "A person, with /makina-approve"],
    ["Delivery", "Open a pull request on Azure DevOps"],
    ["Reviewers", "Name them (type their sign-in names under Other)"],
    ["Reviewers", "ada@example.com"],
    ["Draft", "Ready for review"],
    ["Concurrency", "1"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL, { remoteForge: "azure" })
  expect(answers?.reviewers).toBe("ada@example.com")
  const reviewers = asked.filter((question) => question.header === "Reviewers")
  expect(reviewers[1]?.question).toContain("Type the sign-in names under Other")
})

test("a GitHub source delivering to Azure DevOps is not asked a location its own answers would be taken for", async () => {
  const { ask, asked } = scripted([
    ["Source", "GitHub issues"],
    ["Server", "github.com (the hosted service)"],
    ["Token", "GITHUB_TOKEN"],
    ["Issues", "makina"],
    ["Approval", "A person, with /makina-approve"],
    ["Delivery", "Open a pull request on Azure DevOps"],
    ["Token", "AZURE_DEVOPS_TOKEN"],
    ["Reviewers", "ada@example.com"],
    ["Draft", "Ready for review"],
    ["Concurrency", "1"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL, { remoteForge: "azure" })
  expect(dialogViolations(asked)).toEqual([])
  const headers = asked.map((question) => question.header)
  expect(headers).not.toContain("Collection")
  expect(headers).not.toContain("Repository")
  const written = {
    ...answers,
    repository: "acme/widgets",
  }
  const { config } = editedInitSettings("", written, { remoteForge: "azure" })
  expect(config.azure).toEqual({ tokenEnv: "AZURE_DEVOPS_TOKEN", reviewers: ["ada@example.com"] })
  expect(config.github?.repository).toBe("acme/widgets")
})
