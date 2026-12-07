import { expect, test } from "bun:test"
import { editedInitSettings } from "../src/configInitEdit.ts"
import { currentAnswers } from "../src/initCurrent.ts"
import { runInitWizard } from "../src/initWizard.ts"
import { dialogViolations, SIGNAL, scripted } from "./initWizardFixture.ts"

const KEYCHAIN_CHOICE = "Use the system keychain (asked for in a secure prompt)"
const BASE = { approve: "manual", labels: "makina" }

test("each tracker source that is told keychain writes token_source and no variable, and a rerun reads it back", () => {
  const sources = [
    { source: "github", ...BASE, "token-env": "keychain" },
    { source: "gitlab", ...BASE, "token-env": "keychain" },
    {
      source: "azure",
      approve: "manual",
      labels: "makina",
      "api-url": "https://dev.azure.com/acme",
      project: "widgets",
      "token-env": "keychain",
    },
    {
      source: "jira",
      approve: "manual",
      jql: "project = W",
      site: "https://acme.atlassian.net",
      "email-env": "JIRA_EMAIL",
      "token-env": "keychain",
    },
  ]
  for (const answers of sources) {
    const { text, config } = editedInitSettings("", answers)
    expect(text).toContain('token_source = "keychain"')
    expect(text).not.toContain('token_env = "keychain"')
    expect(config[answers.source as "github"]).toMatchObject({ tokenSource: "keychain" })
    expect(currentAnswers(text)["token-env"]).toBe("keychain")
    expect(editedInitSettings(text, currentAnswers(text)).text).toBe(text)
  }
})

test("a delivery to GitLab from another source takes its token from the keychain when told", () => {
  const answers = {
    source: "plans",
    delivery: "pull_request",
    forge: "gitlab",
    "forge-token-env": "keychain",
  }
  const { text, config } = editedInitSettings("", answers)
  expect(config.gitlab).toMatchObject({ tokenSource: "keychain" })
  expect(currentAnswers(text)["forge-token-env"]).toBe("keychain")
})

test("a rerun that moves a table from a variable to the keychain drops the variable", () => {
  const before = ["[gitlab]", 'token_env = "GITLAB_TOKEN"', ""].join("\n")
  const { text } = editedInitSettings(before, {
    source: "gitlab",
    ...BASE,
    "token-env": "keychain",
  })
  expect(text).toContain('token_source = "keychain"')
  expect(text).not.toContain("token_env")
})

test("the wizard's keychain choice for Jira is answered as keychain and fits a dialog", async () => {
  const { ask, asked } = scripted([
    ["Source", "Jira issues or Azure Boards work items"],
    ["Tracker", "Jira issues"],
    ["Jira", "Jira Cloud"],
    ["Site", "https://example.atlassian.net"],
    ["Email", "JIRA_EMAIL"],
    ["Token", KEYCHAIN_CHOICE],
    ["Issues", "project = MAKINA AND labels = makina"],
    ["Approval", "A person, with /makina-approve"],
    ["Delivery", "Land it on the base branch here"],
    ["Landing", "As one squashed commit"],
    ["Concurrency", "1"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL)
  expect(answers?.["token-env"]).toBe("keychain")
  expect(dialogViolations(asked)).toEqual([])
})
