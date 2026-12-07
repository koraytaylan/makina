import { expect, test } from "bun:test"
import { lstat, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadFactoryConfig } from "../src/config.ts"
import { gitOk } from "../src/git.ts"
import { initializeMakina } from "../src/init.ts"
import type { InitAnswers } from "../src/initAnswers.ts"
import type { InitAsk } from "../src/initWizardAsk.ts"
import { scratchDirectories } from "./execution.ts"
import { pinHermeticGitIdentity } from "./init.ts"

pinHermeticGitIdentity()

const fixture = scratchDirectories("makina-init-answers-")

/** The answer that declines the plan guide. */
const NO_GUIDE = "No, commit nothing"

/** Concurrency a flag asks for. */
const THREE_TASKS = 3

const SIGNAL = new AbortController().signal

const JIRA: InitAnswers = {
  source: "jira",
  approve: "manual",
  site: "https://example.atlassian.net",
  "email-env": "JIRA_EMAIL",
  "token-env": "JIRA_TOKEN",
  jql: "project = ABC",
}

/** Whether a path exists. */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/** A person who answers every question with the option named for its chip, or the first option. */
function answering(chosen: Map<string, string>): { ask: InitAsk; asked: string[] } {
  const asked: string[] = []
  const ask: InitAsk = (questions) => {
    const answers = questions.map((question) => {
      asked.push(question.header)
      return chosen.get(question.header) ?? (question.options[0] as string)
    })
    return Promise.resolve(answers)
  }
  return { ask, asked }
}

test("a tracker source writes the settings and commits nothing: no guide, no scaffold, no ignore file", async () => {
  const root = await fixture()
  const { report } = await initializeMakina(root, "", "code-mode", { answers: JIRA })
  expect(report).toContain("no plan guide added; nothing committed")
  expect(report).toContain("work from jira")
  expect(await gitOk(root, ["rev-list", "--count", "HEAD"])).toBe("1\n")
  expect(await exists(join(root, "docs"))).toBe(false)
  expect(await exists(join(root, ".makina/.gitignore"))).toBe(false)
  const config = await loadFactoryConfig(root)
  expect(config.source?.kind).toBe("jira")
  expect(config.jira?.site).toBe("https://example.atlassian.net")
  // The settings file is the one untracked thing, and it is not a commit.
  expect(await gitOk(root, ["ls-tree", "-r", "--name-only", "HEAD"])).toBe("")
})

test("plans in the repository with the guide declined write settings and commit nothing", async () => {
  const root = await fixture()
  const { report } = await initializeMakina(root, "", "code-mode", {
    answers: { source: "plans", guide: "no", concurrency: String(THREE_TASKS) },
  })
  expect(report).toContain("nothing committed")
  expect((await loadFactoryConfig(root)).concurrency).toBe(THREE_TASKS)
  expect(await exists(join(root, "docs"))).toBe(false)
})

test("flags that cannot be written refuse before anything is created", async () => {
  const root = await fixture()
  await expect(
    initializeMakina(root, "", "code-mode", {
      answers: { ...JIRA, "token-env": "not a variable" },
    }),
  ).rejects.toThrow()
  expect(await exists(join(root, ".git"))).toBe(false)
  expect(await exists(join(root, ".makina"))).toBe(false)
})

test("the wizard answers a first setup, and its answers are written like flags", async () => {
  const root = await fixture()
  const { ask, asked } = answering(new Map([["Guide", NO_GUIDE]]))
  const { report } = await initializeMakina(root, "", "code-mode", {
    wizard: { ask, signal: SIGNAL },
  })
  expect(asked).toContain("Source")
  expect(report).toContain("Settings written")
  expect(report).toContain("nothing committed")
  expect((await loadFactoryConfig(root)).landStrategy).toBe("squash")
})

test("a dismissed wizard changes nothing, and a set-up folder is not asked again without --setup", async () => {
  const root = await fixture()
  const dismissed: InitAsk = () => Promise.resolve(undefined)
  await expect(
    initializeMakina(root, "", "code-mode", { wizard: { ask: dismissed, signal: SIGNAL } }),
  ).rejects.toThrow("refused: the setup was dismissed")
  expect(await exists(join(root, ".makina"))).toBe(false)
  await writeFile(join(root, "placeholder"), "")
  const first = answering(new Map([["Guide", NO_GUIDE]]))
  await initializeMakina(root, "", "code-mode", { wizard: { ask: first.ask, signal: SIGNAL } })
  const again = answering(new Map())
  const settings = await readFile(join(root, ".makina/factory.toml"), "utf8")
  await initializeMakina(root, "", "code-mode", { wizard: { ask: again.ask, signal: SIGNAL } })
  expect(again.asked).toEqual([])
  expect(await readFile(join(root, ".makina/factory.toml"), "utf8")).toBe(settings)
  const forced = answering(new Map([["Guide", NO_GUIDE]]))
  await initializeMakina(root, "", "code-mode", {
    setup: true,
    wizard: { ask: forced.ask, signal: SIGNAL },
  })
  expect(forced.asked).toContain("Source")
})

test("a delivery to the Azure DevOps a remote names writes the reviewers beside the token, and refuses them on a remote elsewhere", async () => {
  const root = await fixture()
  await gitOk(root, ["init", "-q"])
  await gitOk(root, ["remote", "add", "origin", "https://dev.azure.com/org/Project/_git/Repo"])
  const answers: InitAnswers = {
    delivery: "pull_request",
    "forge-token-env": "AZURE_DEVOPS_TOKEN",
    reviewers: "ada@example.com, grace@example.com",
  }
  const { report } = await initializeMakina(root, "", "code-mode", { answers })
  expect(report).toContain("delivery pull_request")
  const config = await loadFactoryConfig(root)
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "azure" })
  expect(config.azure?.reviewers).toEqual(["ada@example.com", "grace@example.com"])

  const elsewhere = await fixture()
  await gitOk(elsewhere, ["init", "-q"])
  await gitOk(elsewhere, ["remote", "add", "origin", "https://github.com/acme/widgets.git"])
  await expect(
    initializeMakina(elsewhere, "", "code-mode", { answers: { reviewers: "ada@example.com" } }),
  ).rejects.toThrow("--reviewers does not apply to a plans source")
  expect(await exists(join(elsewhere, ".makina"))).toBe(false)
})
