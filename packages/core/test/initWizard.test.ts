import { expect, test } from "bun:test"
import { editedInitSettings } from "../src/configInitEdit.ts"
import { runInitWizard } from "../src/initWizard.ts"
import type { InitAsk } from "../src/initWizardAsk.ts"
import type { PlanningQuestion } from "../src/planningQuestion.ts"

/** What a person answers: each question's chip with the option or text that answers it, in the order asked. */
type Script = readonly (readonly [header: string, answer: string])[]

/** Most options a dialog question holds, and the fewest. */
const MOST_OPTIONS = 4
const FEWEST_OPTIONS = 2
/** The longest chip and question a dialog shows. */
const LONGEST_CHIP = 12
const LONGEST_QUESTION = 400
/** How often a refused typed answer is asked again before the wizard gives up. */
const ATTEMPTS = 3
/** Concurrency the person picks. */
const TWO_TASKS = 2

const SIGNAL = new AbortController().signal

const JIRA_QUERY = 'project = ABC AND labels = "makina"'

/** The answers of the common tail every wizard ends with. */
const TAIL: Script = [["Concurrency", "1"]]

/** A port that answers from a script, in order per chip, and records every question put to it. */
function scripted(script: Script): { ask: InitAsk; asked: PlanningQuestion[] } {
  const asked: PlanningQuestion[] = []
  const queues = new Map<string, string[]>()
  for (const [header, answer] of script) {
    queues.set(header, [...(queues.get(header) ?? []), answer])
  }
  const ask: InitAsk = (questions) => {
    const answers = questions.map((question) => {
      asked.push(question)
      const answer = queues.get(question.header)?.shift()
      if (answer === undefined) {
        throw new Error(`no answer scripted for ${question.header}`)
      }
      return answer
    })
    return Promise.resolve(answers)
  }
  return { ask, asked }
}

const PLANS: Script = [
  ["Source", "Plans written in this repository"],
  ["Delivery", "Land it on the base branch here"],
  ["Landing", "As one squashed commit"],
  ...TAIL,
]

test("a Jira source delivered as a GitHub request is asked as valid dialog questions and writes valid settings", async () => {
  const { ask, asked } = scripted([
    ["Source", "Jira issues"],
    ["Jira", "Jira Cloud"],
    ["Site", "https://example.atlassian.net"],
    ["Email", "JIRA_EMAIL"],
    ["Token", "JIRA_API_TOKEN"],
    ["Issues", JIRA_QUERY],
    ["Approval", "A person, with /makina-approve"],
    ["Delivery", "Open a pull request on GitHub"],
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
  for (const question of asked) {
    expect(question.options.length).toBeGreaterThanOrEqual(FEWEST_OPTIONS)
    expect(question.options.length).toBeLessThanOrEqual(MOST_OPTIONS)
    expect([...question.header].length).toBeLessThanOrEqual(LONGEST_CHIP)
    expect([...question.question].length).toBeLessThanOrEqual(LONGEST_QUESTION)
  }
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

test("role models are asked only when the host offers models, inheriting by default", async () => {
  const { ask, asked } = scripted([
    ...PLANS,
    ["Guide", "Yes, as docs/plans/README.md in one commit"],
    ["architect", "opus#high"],
    ["developer", "The main chat's model"],
    ["reviewer", "sonnet"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL, {
    roleModels: ["opus#high", "sonnet", "haiku", "fourth"],
  })
  expect(answers?.["architect-model"]).toBe("opus#high")
  expect(answers?.["reviewer-model"]).toBe("sonnet")
  expect(answers?.["developer-model"]).toBeUndefined()
  const architect = asked.find((question) => question.header === "architect")
  expect(architect?.options).toEqual(["The main chat's model", "opus#high", "sonnet", "haiku"])
})
