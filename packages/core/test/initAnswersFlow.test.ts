import { expect, test } from "bun:test"
import { lstat, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadFactoryConfig } from "../src/config.ts"
import { PERMISSION_MODULUS, PRIVATE_DIRECTORY_MODE } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { initializeMakina } from "../src/init.ts"
import type { InitAnswers } from "../src/initAnswers.ts"
import type { InitAsk } from "../src/initWizardAsk.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { pinHermeticGitIdentity } from "./init.ts"

pinHermeticGitIdentity()

const fixture = scratchDirectories("makina-init-answers-")

/** The answer that declines the plan guide. */
const NO_GUIDE = "No, commit nothing"

/** Concurrency a flag asks for. */
const THREE_TASKS = 3

const SIGNAL = new AbortController().signal

/** Two index entries of ordinary, not executable, files. */
const TWO_ORDINARY_FILES = /^100644 [^\n]+\n100644 /u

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
  const { report } = await initializeMakina(root, "", "code-mode", {
    answers: JIRA,
    skipCheck: true,
  })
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

test("a dismissed wizard changes nothing, and a set-up folder is asked again with its settings as the defaults", async () => {
  const root = await fixture()
  const dismissed: InitAsk = () => Promise.resolve(undefined)
  await expect(
    initializeMakina(root, "", "code-mode", { wizard: { ask: dismissed, signal: SIGNAL } }),
  ).rejects.toThrow("refused: the setup was dismissed")
  expect(await exists(join(root, ".makina"))).toBe(false)
  await writeFile(join(root, "placeholder"), "")
  const first = answering(new Map([["Guide", NO_GUIDE]]))
  await initializeMakina(root, "", "code-mode", { wizard: { ask: first.ask, signal: SIGNAL } })
  const settings = await readFile(join(root, ".makina/factory.toml"), "utf8")
  // The first option of every question of a rerun is the setting it already has.
  const again = answering(new Map([["Guide", NO_GUIDE]]))
  await initializeMakina(root, "", "code-mode", { wizard: { ask: again.ask, signal: SIGNAL } })
  expect(again.asked).toContain("Source")
  expect(await readFile(join(root, ".makina/factory.toml"), "utf8")).toBe(settings)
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
  const { report } = await initializeMakina(root, "", "code-mode", { answers, skipCheck: true })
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

/** The settings of a repository on the default base branch that delivers plans as GitHub pull requests. */
const GITHUB_DELIVERY: InitAnswers = {
  source: "plans",
  guide: "no",
  delivery: "pull_request",
  forge: "github",
  "forge-token-env": "GITHUB_TOKEN",
}

/** A folder set up with `answers` on the default base branch, its check skipped. */
async function setUpWith(answers: InitAnswers): Promise<string> {
  const root = await fixture()
  await initTestRepository(root, "develop")
  await initializeMakina(root, "", "code-mode", { answers, skipCheck: true })
  return root
}

test("a folder set up without the guide gets none from a rerun that checks its settings, nor from changing the delivery", async () => {
  const root = await setUpWith(GITHUB_DELIVERY)
  const head = await gitOk(root, ["rev-parse", "HEAD"])
  const nothing = answering(
    new Map([
      ["Setup", "Nothing, just check them"],
      ["Check", "Save them anyway, I will fix it"],
    ]),
  )
  const { report } = await initializeMakina(root, "", "code-mode", {
    wizard: { ask: nothing.ask, signal: SIGNAL },
  })
  expect(report).toContain("no plan guide added; nothing committed")
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await exists(join(root, "docs"))).toBe(false)
})

test("another forge stated alone moves the request there, and an answer only a request reads is refused for a local delivery", async () => {
  const root = await setUpWith(GITHUB_DELIVERY)
  await initializeMakina(root, "", "code-mode", {
    answers: { forge: "gitlab", "forge-token-env": "GITLAB_TOKEN" },
    skipCheck: true,
  })
  const config = await loadFactoryConfig(root)
  expect(config.delivery).toMatchObject({ kind: "pull_request", forge: "gitlab" })
  expect(config.gitlab?.tokenEnv).toBe("GITLAB_TOKEN")

  const local = await setUpWith({ source: "plans", guide: "no", concurrency: "2" })
  const settings = await readFile(join(local, ".makina/factory.toml"), "utf8")
  await expect(
    initializeMakina(local, "", "code-mode", { answers: { draft: "true" }, skipCheck: true }),
  ).rejects.toThrow("--draft applies only to a delivery as a request (--delivery pull_request)")
  await expect(
    initializeMakina(local, "", "code-mode", {
      answers: { forge: "github", "forge-token-env": "GITHUB_TOKEN" },
      skipCheck: true,
    }),
  ).rejects.toThrow("--forge applies only to a delivery as a request")
  expect(await readFile(join(local, ".makina/factory.toml"), "utf8")).toBe(settings)
})

test("a whole setup that does not state both where work comes from and how it is delivered is refused before anything is written or created", async () => {
  const root = await setUpWith({ ...JIRA, ...GITHUB_DELIVERY, source: "jira" })
  const settings = await readFile(join(root, ".makina/factory.toml"), "utf8")
  await expect(
    initializeMakina(root, "", "code-mode", {
      answers: { concurrency: "4" },
      setup: true,
      skipCheck: true,
    }),
  ).rejects.toThrow(
    "refused: --setup needs --source and --delivery: a whole setup states where work comes from and how a finished plan is delivered",
  )
  await expect(
    initializeMakina(root, "", "code-mode", {
      answers: { source: "plans" },
      setup: true,
      skipCheck: true,
    }),
  ).rejects.toThrow("refused: --setup needs --delivery: a whole setup")
  expect(await readFile(join(root, ".makina/factory.toml"), "utf8")).toBe(settings)

  const fresh = await fixture()
  await expect(
    initializeMakina(fresh, "new/folder", "code-mode", {
      answers: { delivery: "local" },
      setup: true,
    }),
  ).rejects.toThrow("refused: --setup needs --source: a whole setup")
  expect(await exists(join(fresh, "new"))).toBe(false)
})

test("a run whose answers change no setting says the settings were kept, not written", async () => {
  const root = await setUpWith({ source: "plans", guide: "no", concurrency: "2" })
  const { report } = await initializeMakina(root, "", "code-mode", {
    answers: { concurrency: "2" },
    skipCheck: true,
  })
  expect(report).not.toContain("Settings written")
  expect(report).toContain(
    "Settings kept as they are in .makina/factory.toml: work from plans, delivery local.",
  )
})

test("a new folder named with flags that are refused is not created", async () => {
  const root = await fixture()
  await expect(
    initializeMakina(root, "new/folder", "code-mode", {
      answers: { source: "jira", labels: "x" },
    }),
  ).rejects.toThrow("--labels does not apply to a jira source")
  expect(await exists(join(root, "new"))).toBe(false)
  const dismissed: InitAsk = () => Promise.resolve(undefined)
  await expect(
    initializeMakina(root, "new/folder", "code-mode", {
      wizard: { ask: dismissed, signal: SIGNAL },
    }),
  ).rejects.toThrow("refused: the setup was dismissed")
  expect(await exists(join(root, "new"))).toBe(false)
})

test("a rerun that states nothing reads a source written as an inline table as it is", async () => {
  const root = await fixture()
  await initTestRepository(root, "develop")
  const settings = 'source = { kind = "plans", title = "Fix" }\n'
  await Bun.write(join(root, ".makina/factory.toml"), settings)
  await initializeMakina(root, "", "code-mode", { skipCheck: true })
  expect(await readFile(join(root, ".makina/factory.toml"), "utf8")).toBe(settings)
})

test("init gives the .makina directory it creates to its owner alone, and commits the scaffold files with ordinary modes", async () => {
  const root = await fixture()
  await initTestRepository(root, "develop")
  await initializeMakina(root, "", "code-mode")
  expect((await stat(join(root, ".makina"))).mode % PERMISSION_MODULUS).toBe(PRIVATE_DIRECTORY_MODE)
  expect(
    await gitOk(root, ["ls-files", "-s", ".makina/.gitignore", "docs/plans/README.md"]),
  ).toMatch(TWO_ORDINARY_FILES)
})
