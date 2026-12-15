/**
 * The check `/makina-init` makes of its settings: each service they name is reached once with its
 * token, and what it says (a selection, a refused query, a token that is not set or not accepted)
 * is put in words that never quote the token.
 */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { join } from "node:path"
import { parseFactoryConfig } from "../src/config.ts"
import { gitOk } from "../src/git.ts"
import { remoteForgeOf } from "../src/initSettings.ts"
import { checkInitSettings } from "../src/initVerify.ts"
import { captureEnv, withEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { withFakeAzureBoards } from "./fakeAzureBoards.ts"
import { withFakeJira } from "./fakeJira.ts"
import { jiraOptions, TOKEN } from "./sourceJiraFixture.ts"
import {
  AZURE_TOKEN_VARIABLE,
  GITHUB_TOKEN_VARIABLE,
  JIRA_EMAIL_VARIABLE,
  JIRA_SOURCE,
  JIRA_TOKEN_VARIABLE,
  jiraTable,
} from "./watchToolFixture.ts"

const scratch = scratchDirectories("makina-init-verify-")
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
const WRONG_TOKEN = "wrong-test-token"
const AZURE_PROJECT = "Widgets"
const JIRA_VARIABLES = {
  [JIRA_EMAIL_VARIABLE]: "dev@example.test",
  [JIRA_TOKEN_VARIABLE]: TOKEN,
}

let root = ""

beforeEach(async () => {
  root = await scratch()
  await initTestRepository(root)
})

afterEach(() => {
  restoreEnv()
})

/** The settings of a Jira source on `lines`, as the file writes them. */
function jiraSettings(lines: readonly string[]): string {
  const source = Object.entries(JIRA_SOURCE).map(
    ([key, value]) => `${key} = ${JSON.stringify(value)}`,
  )
  return [...lines, "", "[source]", ...source, ""].join("\n")
}

test("a Jira source that answers is checked: what its query selects now is named by key", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    jira.addIssue({ key: "ABC-1", summary: "First" })
    jira.addIssue({ key: "ABC-2", summary: "Second" })
    const config = parseFactoryConfig(jiraSettings(jiraTable(jira)))
    const check = await withEnv(JIRA_VARIABLES, () => checkInitSettings({ root, config }))
    expect(check.ok).toBe(true)
    expect(check.lines).toHaveLength(1)
    expect(check.lines[0]).toContain("selects 2 items now: ABC-1, ABC-2")
    expect(jira.calls().every((request) => request.method === "GET")).toBe(true)
  })
})

test("a query Jira does not accept fails the check with Jira's own words", async () => {
  await withFakeJira(jiraOptions("cloud"), async (jira) => {
    jira.refuseQuery("project", "Field 'project' does not exist.")
    const config = parseFactoryConfig(jiraSettings(jiraTable(jira)))
    const check = await withEnv(JIRA_VARIABLES, () => checkInitSettings({ root, config }))
    expect(check.ok).toBe(false)
    expect(check.lines[0]).toContain("Work source jira cannot be read")
    expect(check.lines[0]).toContain("Field 'project' does not exist.")
  })
})

test("a token variable that is not set, or a token Jira refuses, fails the check without quoting the token", async () => {
  await withFakeJira(jiraOptions("datacenter"), async (jira) => {
    const config = parseFactoryConfig(jiraSettings(jiraTable(jira)))
    const unset = await checkInitSettings({ root, config })
    expect(unset.ok).toBe(false)
    expect(unset.lines[0]).toContain(`${JIRA_TOKEN_VARIABLE}`)
    expect(unset.lines[0]).toContain("is not set")
    const refused = await withEnv({ [JIRA_TOKEN_VARIABLE]: WRONG_TOKEN }, () =>
      checkInitSettings({ root, config }),
    )
    expect(refused.ok).toBe(false)
    expect(refused.lines[0]).toContain("401")
    expect(`${unset.lines.join()}${refused.lines.join()}`).not.toContain(WRONG_TOKEN)
  })
})

test("an Azure Boards source is checked by its tags, and the plain plans source has nothing to check", async () => {
  await withFakeAzureBoards({ project: AZURE_PROJECT, token: TOKEN }, async (azure) => {
    azure.addWorkItem({ title: "Taken", tags: ["makina"] })
    const config = parseFactoryConfig(
      [
        "[azure]",
        `token_env = "${AZURE_TOKEN_VARIABLE}"`,
        `api_url = "${azure.connection.apiUrl}"`,
        `project = "${AZURE_PROJECT}"`,
        "",
        "[source]",
        'kind = "azure"',
        'approve = "manual"',
        'labels = ["makina"]',
        "",
      ].join("\n"),
    )
    const check = await withEnv({ [AZURE_TOKEN_VARIABLE]: TOKEN }, () =>
      checkInitSettings({ root, config }),
    )
    expect(check).toMatchObject({ ok: true })
    expect(check.lines[0]).toContain("selects 1 item now")
  })
  expect(await checkInitSettings({ root, config: parseFactoryConfig("") })).toEqual({
    ok: true,
    lines: [],
  })
})

test("a delivery whose remote does not exist fails the check and names the remote, never a URL", async () => {
  const config = parseFactoryConfig(
    [
      "[github]",
      'token_env = "GITHUB_TOKEN"',
      "",
      "[delivery]",
      'kind = "pull_request"',
      'forge = "github"',
      'remote = "elsewhere"',
      "",
    ].join("\n"),
  )
  const check = await withEnv({ [GITHUB_TOKEN_VARIABLE]: TOKEN }, () =>
    checkInitSettings({ root, config }),
  )
  expect(check.ok).toBe(false)
  expect(check.lines[0]).toContain("Delivery as a request cannot be reached")
  expect(check.lines[0]).toContain("elsewhere")
})

test("a directory that does not exist yet fails cleanly without spawning git, and remoteForgeOf inspects the requested remote", async () => {
  const missing = join(await scratch(), "does-not-exist")
  const config = parseFactoryConfig(
    [
      "[github]",
      'token_env = "GITHUB_TOKEN"',
      "",
      "[source]",
      'kind = "github"',
      'approve = "manual"',
      'labels = ["makina"]',
      "",
      "[delivery]",
      'kind = "pull_request"',
      'forge = "github"',
      "",
    ].join("\n"),
  )
  const check = await withEnv({ [GITHUB_TOKEN_VARIABLE]: TOKEN }, () =>
    checkInitSettings({ root: missing, config }),
  )
  expect(check.ok).toBe(false)
  expect(check.lines[0]).toContain("does not exist yet")
  expect(check.lines[1]).toContain("does not exist yet")

  const repo = await scratch()
  await initTestRepository(repo)
  await gitOk(repo, ["remote", "add", "upstream", "https://gitlab.com/group/project.git"])
  expect(await remoteForgeOf(repo, "upstream")).toBe("gitlab")
  expect(await remoteForgeOf(repo)).toBeUndefined()
})
