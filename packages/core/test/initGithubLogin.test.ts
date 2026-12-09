import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { factoryConfigPath, writeFactoryConfigText } from "../src/config.ts"
import { editedInitSettings } from "../src/configInitEdit.ts"
import { currentAnswers } from "../src/initCurrent.ts"
import { saveSettings } from "../src/initSettings.ts"
import { runInitWizard } from "../src/initWizard.ts"
import { scratchDirectories } from "./execution.ts"
import { dialogViolations, SIGNAL, scripted } from "./initWizardFixture.ts"

const scratch = scratchDirectories("makina-init-gh-")

const GH_CHOICE = "Sign in with the gh command line (no token variable)"
const KEYCHAIN_CHOICE = "Use the system keychain (asked for in a secure prompt)"
const GITHUB_SOURCE = { source: "github", approve: "manual", labels: "makina" }

test("a GitHub source that signs in with the gh login writes token_source and no token variable", () => {
  const { text, config } = editedInitSettings("", { ...GITHUB_SOURCE, "token-env": "gh" })
  expect(config.github).toEqual({ tokenSource: "gh", apiUrl: "https://api.github.com" })
  expect(text).toContain('token_source = "gh"')
  expect(text).not.toContain("token_env")
  expect(editedInitSettings(text, { ...GITHUB_SOURCE, "token-env": "gh" }).text).toBe(text)
})

test("a rerun that moves a GitHub table from a variable to the gh login drops the variable and keeps the API version", () => {
  const before = ["[github]", 'token_env = "GITHUB_TOKEN"', 'api_version = "2022-11-28"', ""].join(
    "\n",
  )
  const { text, config } = editedInitSettings(before, { ...GITHUB_SOURCE, "token-env": "gh" })
  expect(config.github).toMatchObject({ tokenSource: "gh", apiVersion: "2022-11-28" })
  expect(config.github?.tokenEnv).toBeUndefined()
  expect(text).not.toContain("token_env")
})

test("a rerun reads a gh login back as its answer, so confirming every answer changes nothing", () => {
  const { text } = editedInitSettings("", { ...GITHUB_SOURCE, "token-env": "gh" })
  expect(currentAnswers(text)["token-env"]).toBe("gh")
  expect(editedInitSettings(text, currentAnswers(text)).text).toBe(text)
})

test("a delivery to GitHub from another source signs in with the gh login when the forge token answer says so", () => {
  const { config } = editedInitSettings("", {
    source: "plans",
    delivery: "pull_request",
    forge: "github",
    "forge-token-env": "gh",
  })
  expect(config.github).toEqual({ tokenSource: "gh", apiUrl: "https://api.github.com" })
  expect(
    currentAnswers(
      editedInitSettings("", {
        source: "plans",
        delivery: "pull_request",
        forge: "github",
        "forge-token-env": "gh",
      }).text,
    )["forge-token-env"],
  ).toBe("gh")
})

test("the gh login is refused for a service that is not GitHub, without writing anything", async () => {
  const root = await scratch()
  const settings = "# my settings\nbase_branch = 'trunk'\n"
  await writeFactoryConfigText(root, settings)
  const answers = { source: "gitlab", approve: "manual", labels: "makina", "token-env": "gh" }
  // The base branch is saved in the same write, so a partial save would show in the file too.
  await expect(
    saveSettings(root, { branch: "release", saveBranch: true }, answers, undefined),
  ).rejects.toThrow(
    "factory.toml: gitlab.token_env must be the upper-case name of an environment variable, not the token itself",
  )
  expect(await readFile(factoryConfigPath(root), "utf8")).toBe(settings)
})

test("the wizard offers the gh login and the keychain for GitHub after the variables, and the gh choice is answered as gh", async () => {
  const { ask, asked } = scripted([
    ["Source", "GitHub issues"],
    ["Server", "github.com (the hosted service)"],
    ["Token", GH_CHOICE],
    ["Issues", "makina"],
    ["Approval", "A person, with /makina-approve"],
    ["Delivery", "Land it on the base branch here"],
    ["Landing", "As one squashed commit"],
    ["Concurrency", "1"],
    ["Confirm", "Write them"],
  ])
  const answers = await runInitWizard(ask, SIGNAL)
  expect(answers?.["token-env"]).toBe("gh")
  const token = asked.find((question) => question.header === "Token")
  expect(token?.options).toEqual([
    "GITHUB_TOKEN",
    "MAKINA_GITHUB_TOKEN",
    GH_CHOICE,
    KEYCHAIN_CHOICE,
  ])
  expect(dialogViolations(asked)).toEqual([])
})

test("the wizard offers no gh login for a service that is not GitHub, only the keychain beside the variables", async () => {
  const { ask, asked } = scripted([
    ["Source", "GitLab issues"],
    ["Server", "gitlab.com (the hosted service)"],
    ["Token", "GITLAB_TOKEN"],
    ["Issues", "makina"],
    ["Approval", "A person, with /makina-approve"],
    ["Delivery", "Land it on the base branch here"],
    ["Landing", "As one squashed commit"],
    ["Concurrency", "1"],
    ["Confirm", "Write them"],
  ])
  await runInitWizard(ask, SIGNAL)
  const token = asked.find((question) => question.header === "Token")
  expect(token?.options).toEqual(["GITLAB_TOKEN", "MAKINA_GITLAB_TOKEN", KEYCHAIN_CHOICE])
})
