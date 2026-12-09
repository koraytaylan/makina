import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { factoryConfigPath, writeFactoryConfigText } from "../src/config.ts"
import { saveSettings } from "../src/initSettings.ts"
import { parsedLines, refusal } from "./configRefusal.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-token-source-")

test("[github] takes its token from the gh login when token_source says so, and then takes no token_env", () => {
  expect(parsedLines("[github]", 'token_source = "gh"').github).toEqual({
    tokenSource: "gh",
    apiUrl: "https://api.github.com",
  })
  expect(refusal("[github]", 'token_source = "gh"', 'token_env = "GITHUB_TOKEN"')).toBe(
    "factory.toml: github.token_source and github.token_env are two ways to give the token; set only one",
  )
})

test("[github] refuses a token_source other than gh without changing anything", async () => {
  const message =
    "factory.toml: github.token_source must be 'gh' or 'keychain', or left out to use token_env"
  for (const value of ['"env"', '"GH"', '""', "1"]) {
    expect(refusal("[github]", `token_source = ${value}`)).toBe(message)
  }
  // An edit of a file that holds one, which also saves a base branch, is refused and leaves the file as it was.
  const root = await scratch()
  const settings = ["[github]", 'token_source = "env"', ""].join("\n")
  await writeFactoryConfigText(root, settings)
  await expect(
    saveSettings(root, { branch: "release", saveBranch: true }, { concurrency: "2" }, undefined),
  ).rejects.toThrow(message)
  expect(await readFile(factoryConfigPath(root), "utf8")).toBe(settings)
})

test("every service takes its token from the keychain when token_source says so, and then takes no token_env", () => {
  expect(parsedLines("[github]", 'token_source = "keychain"').github?.tokenSource).toBe("keychain")
  expect(parsedLines("[gitlab]", 'token_source = "keychain"').gitlab).toEqual({
    tokenSource: "keychain",
    apiUrl: "https://gitlab.com/api/v4",
  })
  expect(parsedLines("[azure]", 'token_source = "keychain"').azure?.tokenSource).toBe("keychain")
  const { jira } = parsedLines(
    "[jira]",
    'site = "https://example.atlassian.net"',
    'email_env = "JIRA_EMAIL"',
    'token_source = "keychain"',
  )
  expect(jira).toMatchObject({ tokenSource: "keychain", emailEnv: "JIRA_EMAIL" })
  expect(refusal("[gitlab]", 'token_source = "keychain"', 'token_env = "GITLAB_TOKEN"')).toBe(
    "factory.toml: gitlab.token_source and gitlab.token_env are two ways to give the token; set only one",
  )
})

test("only GitHub takes the gh login; every other service refuses it, naming what it takes", () => {
  const tables = [
    ["gitlab", "[gitlab]"],
    ["azure", "[azure]"],
    ["jira", "[jira]", 'site = "https://example.atlassian.net"'],
  ] as const
  for (const [table, ...lines] of tables) {
    expect(refusal(...lines, 'token_source = "gh"')).toBe(
      `factory.toml: ${table}.token_source must be 'keychain', or left out to use token_env`,
    )
  }
})
