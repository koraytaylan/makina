/**
 * A rerun of `/makina-init`: the settings a folder already has are the defaults of every question,
 * the first question asks which part to change, flags change only what they state, and a table whose
 * answers did not change is left exactly as written.
 */
import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { editedInitSettings } from "../src/configInitEdit.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { initializeMakina } from "../src/init.ts"
import { currentAnswers } from "../src/initCurrent.ts"
import { runInitWizard } from "../src/initWizard.ts"
import type { InitCheck } from "../src/initWizardAsk.ts"
import { withEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { withFakeJira } from "./fakeJira.ts"
import {
  AZURE_BOTH,
  AZURE_SOURCE,
  GITHUB_ISSUES,
  GITHUB_NO_LABEL,
  GITHUB_REPOSITORY,
  GITHUB_TO_AZURE_SERVER,
  GITLAB_PROJECT,
  INLINE_PLANS,
  JIRA_AND_GITHUB,
  JIRA_DATACENTER,
  PLANS_TITLE,
  PLANS_TO_AZURE,
  PLANS_TO_GITLAB,
  UNNAMED_FORGE,
} from "./initRerunFixtures.ts"
import { dialogViolations, SIGNAL, scripted } from "./initWizardFixture.ts"

const scratch = scratchDirectories("makina-init-rerun-")

const PASSED: InitCheck = { ok: true, lines: [] }
const FAILED: InitCheck = { ok: false, lines: ["Jira said no."] }

test.each([
  ["Jira delivered to GitHub", JIRA_AND_GITHUB],
  ["Azure DevOps source and delivery", AZURE_BOTH],
  ["GitHub issues of a server a company hosts", GITHUB_ISSUES],
  ["plans with a title condition and a comment", PLANS_TITLE],
  ["GitHub issues of another repository", GITHUB_REPOSITORY],
  ["GitLab issues of another project", GITLAB_PROJECT],
  ["GitHub issues delivered to an Azure DevOps Server", GITHUB_TO_AZURE_SERVER],
  ["a delivery that names no forge beside two forge tables", UNNAMED_FORGE],
  ["GitHub issues with no label, by an assignee, through the gh login", GITHUB_NO_LABEL],
  ["Jira Data Center with a local delivery table and a model", JIRA_DATACENTER],
  ["plans delivered to GitLab from another remote", PLANS_TO_GITLAB],
  ["plans delivered to Azure DevOps", PLANS_TO_AZURE],
  ["Azure Boards work items landed locally", AZURE_SOURCE],
  ["plans as an inline source table", INLINE_PLANS],
])(
  "the answers a file already gives write it back unchanged, comments and all: %s",
  (_name, text) => {
    expect(editedInitSettings(text, currentAnswers(text), { remoteForge: "gitlab" }).text).toBe(
      text,
    )
  },
)

test("what a file states is read as the answers that would write it, and a default is not answered", () => {
  expect(currentAnswers(JIRA_AND_GITHUB)).toEqual({
    source: "jira",
    approve: "manual",
    jql: "project = ABC",
    started: "In Progress",
    site: "https://example.atlassian.net",
    "email-env": "JIRA_EMAIL",
    "token-env": "JIRA_API_TOKEN",
    delivery: "pull_request",
    forge: "github",
    draft: "true",
    "forge-token-env": "GITHUB_TOKEN",
    concurrency: "2",
  })
  expect(currentAnswers("")).toEqual({ source: "plans", delivery: "local" })
})

test("a rerun is asked what to change first, and nothing changed keeps every setting", async () => {
  const current = currentAnswers(JIRA_AND_GITHUB)
  const { ask, asked } = scripted([["Setup", "Nothing, just check them"]])
  const answers = await runInitWizard(ask, SIGNAL, {
    current,
    check: () => Promise.resolve(PASSED),
  })
  expect(asked.map((question) => question.header)).toEqual(["Setup"])
  expect(answers).toEqual(current)
  expect(asked[0]?.question).toContain("work from Jira; delivered as a request on GitHub")
  expect(dialogViolations(asked)).toEqual([])
})

test("changing only the delivery asks about it alone and keeps the source, its query and the state names", async () => {
  const current = currentAnswers(JIRA_AND_GITHUB)
  const { ask, asked } = scripted([
    ["Setup", "How a finished plan is delivered"],
    ["Delivery", "Land it on the base branch here"],
    ["Landing", "As a merge commit"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL, { current })
  expect(asked.map((question) => question.header)).toEqual([
    "Setup",
    "Delivery",
    "Landing",
    "Confirm",
  ])
  expect(answers).toMatchObject({
    source: "jira",
    jql: "project = ABC",
    started: "In Progress",
    "token-env": "JIRA_API_TOKEN",
    delivery: "local",
    "land-strategy": "merge",
    concurrency: "2",
  })
  expect(answers).not.toHaveProperty("forge")
  // They write the settings without losing the Jira site's table or the source's state name.
  const { text } = editedInitSettings(JIRA_AND_GITHUB, answers ?? {})
  expect(text).toContain('started = "In Progress"')
  expect(text).toContain("[jira]")
})

test("every question of a rerun offers the setting it has first, and a value that is no option is offered to keep", async () => {
  const current = { source: "plans", delivery: "local", concurrency: "7", "land-strategy": "merge" }
  const { ask, asked } = scripted([
    ["Source", "Plans written in this repository (current)"],
    ["Delivery", "Land it on the base branch here (current)"],
    ["Landing", "As a merge commit (current)"],
    ["Concurrency", "Keep 7"],
    ["Guide", "No, commit nothing"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL, { current })
  expect(asked.map((question) => question.options[0])).toEqual([
    "Plans written in this repository (current)",
    "Land it on the base branch here (current)",
    "As a merge commit (current)",
    "Keep 7",
    "Yes, as docs/plans/README.md in one commit",
    "Write them",
  ])
  expect(answers).toMatchObject({ concurrency: "7", "land-strategy": "merge" })
  expect(dialogViolations(asked)).toEqual([])
})

test("a guide already in the repository is not offered again", async () => {
  const { ask, asked } = scripted([
    ["Source", "Plans written in this repository"],
    ["Delivery", "Land it on the base branch here"],
    ["Landing", "As one squashed commit"],
    ["Concurrency", "1"],
    ["Confirm", "Write them"],
  ])
  await runInitWizard(ask, SIGNAL, { guideExists: true })
  expect(asked.map((question) => question.header)).not.toContain("Guide")
})

test("a failed check offers changing the answers, which then are the defaults, or saving them anyway", async () => {
  const current = currentAnswers(JIRA_AND_GITHUB)
  const checks = [FAILED, PASSED]
  const seen: Record<string, string | undefined>[] = []
  const { ask, asked } = scripted([
    ["Setup", "Nothing, just check them"],
    ["Check", "Change the answers"],
    ["Setup", "Where work comes from"],
    ["Source", "Jira issues or Azure Boards work items (current)"],
    ["Tracker", "Jira issues (current)"],
    ["Jira", "Jira Cloud (current)"],
    ["Site", "Keep https://example.atlassian.net"],
    ["Email", "JIRA_EMAIL (current)"],
    ["Token", "JIRA_API_TOKEN (current)"],
    ["Issues", "Keep project = ABC"],
    ["Approval", "A person, with /makina-approve (current)"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL, {
    current,
    check: (draft) => {
      seen.push({ ...draft })
      return Promise.resolve(checks.shift() ?? PASSED)
    },
  })
  expect(seen).toHaveLength(2)
  expect(asked.find((question) => question.header === "Check")?.question).toContain("Jira said no.")
  expect(answers).toMatchObject({ source: "jira", jql: "project = ABC", started: "In Progress" })
  expect(dialogViolations(asked)).toEqual([])

  const saved = scripted([
    ["Setup", "Nothing, just check them"],
    ["Check", "Save them anyway, I will fix it"],
  ])
  expect(
    await runInitWizard(saved.ask, SIGNAL, { current, check: () => Promise.resolve(FAILED) }),
  ).toEqual(current)
  const cancelled = scripted([
    ["Setup", "Nothing, just check them"],
    ["Check", "Cancel, change nothing"],
  ])
  expect(
    await runInitWizard(cancelled.ask, SIGNAL, { current, check: () => Promise.resolve(FAILED) }),
  ).toBeUndefined()
})

/** A repository whose settings are `text`, and its settings file. */
async function repositoryWith(text: string): Promise<{ root: string; settings: string }> {
  const root = await scratch()
  await initTestRepository(root)
  const settings = join(root, ".makina/factory.toml")
  await Bun.write(settings, text)
  return { root, settings }
}

test("flags change only what they state: a concurrency alone keeps the source, its title condition and the API version", async () => {
  const { root, settings } = await repositoryWith(GITHUB_ISSUES)
  const { report } = await initializeMakina(root, "", "code-mode", {
    answers: { concurrency: "3" },
    skipCheck: true,
  })
  const text = await readFile(settings, "utf8")
  expect(text).toContain('title = "Fix"')
  expect(text).toContain('api_version = "2022-11-28"')
  expect(text).toContain('api_url = "https://github.example.com/api/v3"')
  expect(text).toContain("concurrency = 3")
  expect(report).toContain("work from github")
  expect(report).toContain("Check skipped")
})

test("a flag that names another source drops the old source's own settings and keeps the delivery", async () => {
  const { root, settings } = await repositoryWith(JIRA_AND_GITHUB)
  await initializeMakina(root, "", "code-mode", { answers: { source: "plans" }, skipCheck: true })
  const text = await readFile(settings, "utf8")
  expect(text).toContain('kind = "plans"')
  expect(text).not.toContain("jql")
  expect(text).toContain("[delivery]")
  expect(text).toContain("draft = true")
})

test("a rerun with no flags and no dialog leaves the settings as they are and says what its check found", async () => {
  const { root, settings } = await repositoryWith(JIRA_AND_GITHUB)
  const { report } = await initializeMakina(root, "", "code-mode")
  expect(await readFile(settings, "utf8")).toBe(JIRA_AND_GITHUB)
  expect(report).toContain("Check failed")
  expect(report).toContain("JIRA_API_TOKEN")
})

test("flags whose services do not answer are refused with nothing changed, unless --skip-check saves them", async () => {
  const { root, settings } = await repositoryWith(GITHUB_ISSUES)
  await writeFile(join(root, "keep"), "")
  await expect(
    initializeMakina(root, "", "code-mode", { answers: { concurrency: "3" } }),
  ).rejects.toThrow("refused: Work source github cannot be read")
  expect(await readFile(settings, "utf8")).toBe(GITHUB_ISSUES)
  const saved = await initializeMakina(root, "", "code-mode", {
    answers: { concurrency: "3" },
    skipCheck: true,
  })
  expect(saved.report).toContain("Settings written")
  expect(await readFile(settings, "utf8")).toContain("concurrency = 3")
})

test("a rerun with no flags and no dialog commits nothing in a folder whose work comes from a tracker", async () => {
  const { root } = await repositoryWith(JIRA_AND_GITHUB)
  await gitOk(root, ["commit", "--allow-empty", "-m", "chore: initial commit"])
  const { report } = await initializeMakina(root, "", "code-mode")
  expect(report).toContain("nothing committed")
  expect(await gitOk(root, ["rev-list", "--count", "HEAD"])).toBe("1\n")
  expect(await pathPresent(join(root, "docs/plans/README.md"))).toBe(false)
})

test("initializing a new non-existent folder with external service answers skips pre-mkdir check instead of failing missing directory", async () => {
  const parent = await scratch()
  const target = join(parent, "brand-new")
  const { directory, report } = await initializeMakina(parent, target, "code-mode", {
    answers: {
      source: "plans",
      delivery: "pull_request",
      forge: "github",
      "forge-token-env": "GITHUB_TOKEN",
    },
    setup: true,
  })
  expect(directory).toBe(target)
  expect(report).toContain("Check deferred:")
  expect(report).not.toContain("--skip-check")
})

test("first-time wizard retry switching source away from a pull-request forge preserves the forge credentials", async () => {
  const checks: InitCheck[] = [FAILED, PASSED]
  const answers = await runInitWizard(
    scripted([
      ["Source", "GitHub issues"],
      ["Server", "A GitHub server my company hosts"],
      ["API address", "https://github.example.com/api/v3"],
      ["Token", "GITHUB_TOKEN"],
      ["Issues", "makina"],
      ["Approval", "A person, with /makina-approve"],
      ["Delivery", "Open a pull request on GitHub"],
      ["Draft", "Ready for review"],
      ["Concurrency", "1"],
      ["Confirm", "Write them"],
      ["Check", "Change the answers"],
      ["Setup", "Where work comes from"],
      ["Source", "Plans written in this repository"],
      ["Guide", "Yes, as docs/plans/README.md in one commit"],
      ["Confirm", "Write them"],
    ]).ask,
    SIGNAL,
    {
      check: () => Promise.resolve(checks.shift() ?? PASSED),
    },
  )
  expect(answers).toMatchObject({
    source: "plans",
    delivery: "pull_request",
    forge: "github",
    "forge-token-env": "GITHUB_TOKEN",
    "forge-api-url": "https://github.example.com/api/v3",
  })
  const edited = editedInitSettings("", answers ?? {})
  expect(edited.text).toContain('token_env = "GITHUB_TOKEN"')
  expect(edited.text).toContain('api_url = "https://github.example.com/api/v3"')
})

const JIRA_EMAIL_VAR = "JIRA_EMAIL"
const JIRA_TOKEN_VAR = "JIRA_TOKEN"

test("a new non-existent folder with a remote-free Jira source checks Jira before mkdir and defers remote checks", async () => {
  await withFakeJira(
    { deployment: "cloud", email: "ada@example.com", token: "jira-secret" },
    async (jira) => {
      jira.addIssue({ key: "ABC-1", summary: "Fix it" })
      const parent = await scratch()
      const target = join(parent, "jira-brand-new")
      const { directory, report } = await withEnv(
        { [JIRA_EMAIL_VAR]: "ada@example.com", [JIRA_TOKEN_VAR]: "jira-secret" },
        () =>
          initializeMakina(parent, target, "code-mode", {
            answers: {
              source: "jira",
              approve: "manual",
              deployment: "cloud",
              site: jira.connection.site,
              "email-env": JIRA_EMAIL_VAR,
              "token-env": JIRA_TOKEN_VAR,
              jql: "project = ABC",
              started: "In Progress",
              delivery: "pull_request",
              forge: "github",
              "forge-token-env": "GITHUB_TOKEN",
            },
            setup: true,
          }),
      )
      expect(directory).toBe(target)
      expect(report).toContain("Check passed: Jira answered:")
      expect(report).toContain("Remote service checks deferred")
      expect(report).not.toContain("--skip-check")
    },
  )
})
