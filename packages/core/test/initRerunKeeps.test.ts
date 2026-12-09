/**
 * What a rerun of `/makina-init` keeps of the sections it states nothing about, by flags, by the
 * wizard and by the wizard's answers sent as flags: every table as written, comments and all.
 */
import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { loadFactoryConfig } from "../src/config.ts"
import { editedInitSettings } from "../src/configInitEdit.ts"
import { gitOk } from "../src/git.ts"
import { initializeMakina } from "../src/init.ts"
import { type InitAnswers, initFlags, parseInitArguments, SETUP_FLAG } from "../src/initAnswers.ts"
import { currentAnswers } from "../src/initCurrent.ts"
import { runInitWizard } from "../src/initWizard.ts"
import type { InitAsk, InitCheck } from "../src/initWizardAsk.ts"
import { MAX_DECISION_OPTION_CHARACTERS, type PlanningQuestion } from "../src/planningQuestion.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import {
  AZURE_BOTH,
  GITHUB_NO_LABEL,
  GITHUB_REPOSITORY,
  GITHUB_SERVER_BOTH,
  GITHUB_TO_AZURE_SERVER,
  GITLAB_BOTH,
  GITLAB_PROJECT,
  JIRA_DATACENTER,
  PLANS_TITLE,
  PLANS_TO_AZURE,
  PLANS_TO_GITHUB_DRAFTS,
  PLANS_TO_GITLAB,
  UNNAMED_FORGE,
} from "./initRerunFixtures.ts"
import { dialogViolations, SIGNAL, scripted } from "./initWizardFixture.ts"

const scratch = scratchDirectories("makina-init-keeps-")

const PASSED: InitCheck = { ok: true, lines: [] }

/** How often the long query repeats its condition, past a dialog's option bound. */
const LONG_QUERY_CONDITIONS = 5

/** A repository on the default base branch whose settings are `text`, with an `origin` remote when one is given. */
async function repositoryOn(text: string, origin?: string): Promise<string> {
  const root = await scratch()
  await initTestRepository(root, "develop")
  if (origin !== undefined) {
    await gitOk(root, ["remote", "add", "origin", origin])
  }
  await Bun.write(join(root, ".makina/factory.toml"), text)
  return root
}

/** The settings of `root` as written. */
function settingsOf(root: string): Promise<string> {
  return readFile(join(root, ".makina/factory.toml"), "utf8")
}

test.each([
  ["GitHub issues delivered to an Azure DevOps Server", GITHUB_TO_AZURE_SERVER],
  ["a delivery that names no forge beside two forge tables", UNNAMED_FORGE],
  ["GitHub issues of another repository", GITHUB_REPOSITORY],
  ["GitLab issues of another project", GITLAB_PROJECT],
  ["plans delivered to Azure DevOps", PLANS_TO_AZURE],
  ["plans delivered to GitLab from another remote", PLANS_TO_GITLAB],
  ["plans delivered to GitHub from another remote as drafts", PLANS_TO_GITHUB_DRAFTS],
])(
  "a flag about another setting leaves every table as written, comments and all: %s",
  async (_name, text) => {
    const root = await repositoryOn(text, "https://gitlab.com/acme/widgets.git")
    await initializeMakina(root, "", "code-mode", {
      answers: { concurrency: "4" },
      skipCheck: true,
    })
    expect((await settingsOf(root)).replace("concurrency = 4\n", "")).toBe(text)
  },
)

test.each([
  ["--forge", { forge: "gitlab" }, 'forge = "github"', 'forge = "gitlab"'],
  [
    "--forge-token-env",
    { "forge-token-env": "OTHER_TOKEN" },
    'token_env = "GITHUB_TOKEN"',
    'token_env = "OTHER_TOKEN"',
  ],
  ["--remote", { remote: "origin" }, 'remote = "upstream"', 'remote = "origin"'],
  ["--draft", { draft: "false" }, "draft = true", "draft = false"],
] as const)(
  "%s stated alone over a delivery that states its forge, remote and draft changes only its own line",
  async (_flag, answers, before, after) => {
    const root = await repositoryOn(PLANS_TO_GITHUB_DRAFTS, "https://github.com/acme/widgets.git")
    await initializeMakina(root, "", "code-mode", { answers, skipCheck: true })
    expect(await settingsOf(root)).toBe(PLANS_TO_GITHUB_DRAFTS.replace(before, after))
  },
)

test("a flag about another setting keeps the title condition of plans, and the comment in its table", async () => {
  const root = await repositoryOn(PLANS_TITLE)
  await initializeMakina(root, "", "code-mode", { answers: { concurrency: "4" }, skipCheck: true })
  expect((await loadFactoryConfig(root)).planFilter).toEqual({ title: "Fix" })
  expect(await settingsOf(root)).toBe(PLANS_TITLE.replace("concurrency = 2", "concurrency = 4"))
})

/** A person who picks the first option of every question but the first, which asks for the part named. */
function firstOptions(part: string): { ask: InitAsk; asked: PlanningQuestion[] } {
  const asked: PlanningQuestion[] = []
  const ask: InitAsk = (questions) =>
    Promise.resolve(
      questions.map((question) => {
        asked.push(question)
        if (question.header === "Setup") {
          return part
        }
        return question.options[0] as string
      }),
    )
  return { ask, asked }
}

test.each([
  ["GitHub issues of another repository", GITHUB_REPOSITORY],
  ["GitLab issues of another project", GITLAB_PROJECT],
  ["GitHub issues with no label, by an assignee", GITHUB_NO_LABEL],
  ["GitHub issues delivered to an Azure DevOps Server", GITHUB_TO_AZURE_SERVER],
])(
  "a wizard rerun of where work comes from that confirms every answer changes nothing: %s",
  async (_name, text) => {
    const { ask, asked } = firstOptions("Where work comes from")
    const answers = await runInitWizard(ask, SIGNAL, {
      current: currentAnswers(text),
      check: () => Promise.resolve(PASSED),
    })
    expect(asked.map((question) => question.header)).toContain("Source")
    expect(editedInitSettings(text, answers ?? {}).text).toBe(text)
    expect(dialogViolations(asked)).toEqual([])
  },
)

test.each([
  ["GitHub issues delivered to an Azure DevOps Server", GITHUB_TO_AZURE_SERVER],
  ["Azure DevOps source and delivery", AZURE_BOTH],
  ["plans delivered to Azure DevOps", PLANS_TO_AZURE],
  ["a delivery that names no forge beside two forge tables", UNNAMED_FORGE],
])(
  "a wizard rerun that checks the settings and changes nothing leaves every table as written: %s",
  async (_name, text) => {
    const { ask } = firstOptions("Nothing, just check them")
    const answers = await runInitWizard(ask, SIGNAL, {
      current: currentAnswers(text),
      remoteForge: "gitlab",
    })
    expect(editedInitSettings(text, answers ?? {}, { remoteForge: "gitlab" }).text).toBe(text)
  },
)

test("a long current answer is offered within a dialog's bound and kept whole", async () => {
  const jql = `project = ABC AND ${"labels = makina AND ".repeat(LONG_QUERY_CONDITIONS)}status = Open`
  expect(jql.length).toBeGreaterThan(MAX_DECISION_OPTION_CHARACTERS)
  const text = JIRA_DATACENTER.replace('jql = "project = ABC"', `jql = ${JSON.stringify(jql)}`)
  const { ask, asked } = firstOptions("Where work comes from")
  const answers = await runInitWizard(ask, SIGNAL, { current: currentAnswers(text) })
  expect(dialogViolations(asked)).toEqual([])
  expect(answers?.jql).toBe(jql)
  expect(editedInitSettings(text, answers ?? {}).text).toBe(text)
})

test.each([
  ["GitHub on a company's server", GITHUB_SERVER_BOTH, "[github]"],
  ["GitLab of another project", GITLAB_BOTH, "[gitlab]"],
  ["Azure DevOps", AZURE_BOTH, "[azure]"],
])(
  "moving the source of %s to plans keeps the delivery and its forge's table as written",
  async (_name, text, table) => {
    const root = await repositoryOn(text)
    await initializeMakina(root, "", "code-mode", { answers: { source: "plans" }, skipCheck: true })
    const written = await settingsOf(root)
    expect(written).toContain('kind = "plans"')
    const tableOf = (settings: string) => settings.slice(settings.indexOf(table)).split("\n\n")[0]
    expect(tableOf(written)).toBe(tableOf(text))
    expect(written).toEndWith(text.slice(text.indexOf("[delivery]")))

    const { ask } = scripted([
      ["Setup", "Where work comes from"],
      ["Source", "Plans written in this repository"],
      ["Guide", "No, commit nothing"],
      ["Confirm", "Write them"],
    ])
    const answers = await runInitWizard(ask, SIGNAL, {
      current: currentAnswers(text),
      check: () => Promise.resolve(PASSED),
    })
    expect(tableOf(editedInitSettings(text, answers ?? {}).text)).toBe(tableOf(text))
  },
)

/** The wizard's answers sent as the flags the OpenCode TUI gives its server command. */
function asTuiFlags(answers: InitAnswers | undefined) {
  return parseInitArguments(`${initFlags(answers ?? {})} --${SETUP_FLAG}`)
}

test("the wizard's answers sent as flags are written as the wizard gave them, so an answer it dropped stays dropped", async () => {
  const github = await repositoryOn(GITHUB_SERVER_BOTH)
  const hosted = await runInitWizard(
    scripted([
      ["Setup", "Where work comes from"],
      ["Source", "GitHub issues (current)"],
      ["Server", "github.com (the hosted service)"],
      ["Token", "GITHUB_TOKEN (current)"],
      ["Issues", "makina (current)"],
      ["Approval", "A person, with /makina-approve (current)"],
      ["Confirm", "Write them"],
    ]).ask,
    SIGNAL,
    { current: currentAnswers(GITHUB_SERVER_BOTH) },
  )
  const parsed = asTuiFlags(hosted)
  await initializeMakina(github, "", "code-mode", { ...parsed, skipCheck: true })
  expect(await settingsOf(github)).not.toContain("api_url")

  const cloud = [
    "[jira]",
    'site = "https://jira.example.com"',
    'email_env = "JIRA_EMAIL"',
    'token_env = "JIRA_TOKEN"',
    "",
    "[source]",
    'kind = "jira"',
    'approve = "manual"',
    'jql = "project = ABC"',
    "",
  ].join("\n")
  const jira = await repositoryOn(cloud)
  const datacenter = await runInitWizard(
    scripted([
      ["Setup", "Where work comes from"],
      ["Source", "Jira issues or Azure Boards work items (current)"],
      ["Tracker", "Jira issues (current)"],
      ["Jira", "Jira Data Center, which my company hosts"],
      ["Site", "Keep https://jira.example.com"],
      ["Token", "JIRA_TOKEN (current)"],
      ["Issues", "Keep project = ABC"],
      ["Approval", "A person, with /makina-approve (current)"],
      ["Confirm", "Write them"],
    ]).ask,
    SIGNAL,
    { current: currentAnswers(cloud) },
  )
  await initializeMakina(jira, "", "code-mode", { ...asTuiFlags(datacenter), skipCheck: true })
  const written = await settingsOf(jira)
  expect(written).toContain('deployment = "datacenter"')
  expect(written).not.toContain("email_env")
})
