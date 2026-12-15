import { expect, test } from "bun:test"
import { editedInitSettings } from "../src/configInitEdit.ts"
import { runInitWizard } from "../src/initWizard.ts"
import { askVariable, type InitAsk } from "../src/initWizardAsk.ts"
import { dialogViolations, type Script, SIGNAL, scripted } from "./initWizardFixture.ts"

/** How often a refused typed answer is asked again before the wizard gives up. */
const ATTEMPTS = 3
/** Concurrency the person picks. */
const TWO_TASKS = 2

const JIRA_QUERY = 'project = ABC AND labels = "makina"'

/** The answers of the common tail every wizard ends with. */
const TAIL: Script = [["Concurrency", "1"]]

const PLANS: Script = [
  ["Source", "Plans written in this repository"],
  ["Delivery", "Land it on the base branch here"],
  ["Landing", "As one squashed commit"],
  ...TAIL,
]

test("a Jira source delivered as a GitHub request is asked as valid dialog questions and writes valid settings", async () => {
  const { ask, asked } = scripted([
    ["Source", "Jira issues or Azure Boards work items"],
    ["Tracker", "Jira issues"],
    ["Jira", "Jira Cloud"],
    ["Site", "https://example.atlassian.net"],
    ["Email", "JIRA_EMAIL"],
    ["Token", "JIRA_API_TOKEN"],
    ["Issues", JIRA_QUERY],
    ["Approval", "A person, with /makina-approve"],
    ["Delivery", "Open a pull request on GitHub"],
    ["Server", "github.com (the hosted service)"],
    ["Token", "GITHUB_TOKEN"],
    ["Draft", "As a draft"],
    ["Concurrency", String(TWO_TASKS)],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL)
  expect(answers).toEqual(
    Object.fromEntries([
      ["source", "jira"],
      ["deployment", "cloud"],
      ["site", "https://example.atlassian.net"],
      ["email-env", "JIRA_EMAIL"],
      ["token-env", "JIRA_API_TOKEN"],
      ["jql", JIRA_QUERY],
      ["approve", "manual"],
      ["delivery", "pull_request"],
      ["forge", "github"],
      ["forge-token-env", "GITHUB_TOKEN"],
      ["draft", "true"],
      ["concurrency", String(TWO_TASKS)],
    ]),
  )
  expect(dialogViolations(asked)).toEqual([])
  // The answers are exactly what the settings writer takes.
  const { config } = editedInitSettings("", answers ?? {})
  expect(config.jira?.site).toBe("https://example.atlassian.net")
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "github", draft: true })
  expect(config.concurrency).toBe(TWO_TASKS)
})

test("plans kept in the repository ask for the guide and a local landing, and no service", async () => {
  const { ask, asked } = scripted([
    ...PLANS,
    ["Guide", "No, commit nothing"],
    ["Confirm", "Write them"],
  ])
  expect(await runInitWizard(ask, SIGNAL)).toEqual(
    Object.fromEntries([
      ["source", "plans"],
      ["delivery", "local"],
      ["land-strategy", "squash"],
      ["concurrency", "1"],
      ["guide", "no"],
    ]),
  )
  expect(asked.map((question) => question.header)).not.toContain("Token")
})

test("a typed answer that cannot be a setting is asked again with the reason, then given up on", async () => {
  const { ask, asked } = scripted([
    ["Source", "GitHub issues"],
    ["Server", "A GitHub server my company hosts"],
    ["API address", "http://insecure.example/api/v3"],
    ["API address", "https://github.example.com/api/v3"],
    ["Token", "my_lower_case"],
    ["Token", "still_lower"],
    ["Token", "and_lower"],
  ])
  expect(await runInitWizard(ask, SIGNAL)).toBeUndefined()
  const tokens = asked.filter((question) => question.header === "Token")
  expect(tokens).toHaveLength(ATTEMPTS)
  expect(tokens[1]?.question).toContain("upper-case name of an environment variable")
  const addresses = asked.filter((question) => question.header === "API address")
  expect(addresses[1]?.question).toContain("https")
})

test("a dismissed question or a cancelled confirmation ends the wizard with nothing answered", async () => {
  const dismissed: InitAsk = () => Promise.resolve(undefined)
  expect(await runInitWizard(dismissed, SIGNAL)).toBeUndefined()
  const { ask } = scripted([
    ...PLANS,
    ["Guide", "Yes, as docs/plans/README.md in one commit"],
    ["Confirm", "Cancel, change nothing"],
  ])
  expect(await runInitWizard(ask, SIGNAL)).toBeUndefined()
})

test("Cancel setup on a typed question ends the wizard at once", async () => {
  const { ask, asked } = scripted([
    ["Source", "Jira issues or Azure Boards work items"],
    ["Tracker", "Jira issues"],
    ["Jira", "Jira Cloud"],
    ["Site", "Cancel setup"],
  ])
  expect(await runInitWizard(ask, SIGNAL)).toBeUndefined()
  expect(asked.filter((question) => question.header === "Site")).toHaveLength(1)
})

test("a check that keeps failing is still put to the person, without changing the answers once the rounds are spent", async () => {
  const change: Script = [
    ["Check", "Change the answers"],
    ["Source", "Plans written in this repository (current)"],
    ["Delivery", "Land it on the base branch here (current)"],
    ["Landing", "As one squashed commit (current)"],
    ["Concurrency", "1 (current)"],
    ["Guide", "No, commit nothing (current)"],
    ["Confirm", "Write them"],
  ]
  const { ask, asked } = scripted([
    ...PLANS,
    ["Guide", "No, commit nothing"],
    ["Confirm", "Write them"],
    ...change,
    ...change,
    ...change,
    ["Check", "Cancel, change nothing"],
  ])
  const failed = () => Promise.resolve({ ok: false, lines: ["GitHub said no."] })
  expect(await runInitWizard(ask, SIGNAL, { check: failed })).toBeUndefined()
  const checks = asked.filter((question) => question.header === "Check")
  expect(checks).toHaveLength(ATTEMPTS + 1)
  expect(checks.at(-1)?.options).toEqual([
    "Save them anyway, I will fix it",
    "Cancel, change nothing",
  ])
  expect(dialogViolations(asked)).toEqual([])
})

test("a declined guide stays declined when a failed check sends the person back to change the delivery", async () => {
  const { ask } = scripted([
    ["Source", "Plans written in this repository"],
    ["Delivery", "Open a pull request on GitHub"],
    ["Server", "github.com (the hosted service)"],
    ["Token", "GITHUB_TOKEN"],
    ["Draft", "Ready for review"],
    ["Concurrency", "1"],
    ["Guide", "No, commit nothing"],
    ["Confirm", "Write them"],
    ["Check", "Change the answers"],
    ["Setup", "How a finished plan is delivered"],
    ["Delivery", "Open a pull request on GitHub (current)"],
    ["Server", "github.com (the hosted service) (current)"],
    ["Token", "GITHUB_TOKEN (current)"],
    ["Draft", "Ready for review (current)"],
    ["Confirm", "Write them"],
  ])
  const checks = [
    { ok: false, lines: ["GitHub said no."] },
    { ok: true, lines: [] },
  ]
  const answers = await runInitWizard(ask, SIGNAL, {
    check: () => Promise.resolve(checks.shift() ?? { ok: true, lines: [] }),
  })
  expect(answers?.guide).toBe("no")
})

test("askVariable keeps token source choices when current is empty or past the kept suggestions", async () => {
  const sources = [
    { label: "Use gh", value: "gh" },
    { label: "Use the system keychain", value: "keychain" },
  ]
  const suggestions = ["GITHUB_TOKEN", "MAKINA_GITHUB_TOKEN", "CUSTOM_FALLBACK"]
  await Promise.all(
    ["", "CUSTOM_FALLBACK"].map(async (current) => {
      const { ask, asked } = scripted([["Token", "Use the system keychain"]])
      const session = { ask, signal: SIGNAL, context: {}, draft: {} }
      const answer = await askVariable(
        session,
        { header: "Token", question: "Token?", current },
        suggestions,
        sources,
      )
      expect(answer).toBe("keychain")
      expect(asked[0]?.options).toContain("Use the system keychain")
      expect(dialogViolations(asked)).toEqual([])
    }),
  )
})

test("fixed-choice questions reject unknown typed text instead of falling back, and self-hosted delivery records forge-api-url", async () => {
  const { ask, asked } = scripted([
    ["Source", "Plans written in this repository"],
    ["Delivery", "typo-delivery"],
    ["Delivery", "Open a merge request on GitLab"],
    ["Server", "A GitLab server my company hosts"],
    ["API address", "https://gitlab.example.com/api/v4"],
    ["Token", "GITLAB_TOKEN"],
    ["Draft", "Ready for review"],
    ["Concurrency", "1"],
    ["Guide", "No, commit nothing"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL)
  expect(answers).toMatchObject({
    delivery: "pull_request",
    forge: "gitlab",
    "forge-api-url": "https://gitlab.example.com/api/v4",
    "forge-token-env": "GITLAB_TOKEN",
  })
  const deliveries = asked.filter((question) => question.header === "Delivery")
  expect(deliveries).toHaveLength(2)
  expect(deliveries[1]?.question).toContain("Choose one of the listed options")
})
