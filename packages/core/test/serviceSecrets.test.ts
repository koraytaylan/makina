import { afterEach, expect, test } from "bun:test"
import type { Readable } from "node:stream"
import { applyFactoryConfig, parseFactoryConfig } from "../src/config.ts"
import { BASH_PROGRAM } from "../src/execution.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import { runShell, spawnRoleProcess } from "../src/runShell.ts"
import { SERVICE_SECRETS_REGISTRY, withoutServiceSecrets } from "../src/serviceSecrets.ts"
import { withEnv } from "./env.ts"
import { removeScratchDirectories, scratchDirectories } from "./execution.ts"

afterEach(removeScratchDirectories)
const scratch = scratchDirectories("service-secrets-")

const GITHUB_SECRET = "MAKINA_SECRETS_TEST_GITHUB_TOKEN"
const AZURE_SECRET = "MAKINA_SECRETS_TEST_AZURE_TOKEN"
const GITLAB_SECRET = "MAKINA_SECRETS_TEST_GITLAB_TOKEN"
const JIRA_SECRET = "MAKINA_SECRETS_TEST_JIRA_TOKEN"
const JIRA_EMAIL = "MAKINA_SECRETS_TEST_JIRA_EMAIL"
const SECOND_REPOSITORY_SECRET = "MAKINA_SECRETS_TEST_SECOND_TOKEN"
const UNRELATED = "MAKINA_SECRETS_TEST_UNRELATED"
const FAKE_TOKEN = "test-token"
const KEPT = "kept"

/** Settings naming every service variable this file's tests set. */
const ALL_SERVICES = `
[github]
token_env = "${GITHUB_SECRET}"

[gitlab]
token_env = "${GITLAB_SECRET}"

[azure]
token_env = "${AZURE_SECRET}"

[jira]
site = "https://jira.example.test"
email_env = "${JIRA_EMAIL}"
token_env = "${JIRA_SECRET}"
`

/** A command that prints the GitHub secret, or `unset`, then the unrelated variable. */
const PROBE = `printf '%s|%s' "\${${GITHUB_SECRET}-unset}" "\${${UNRELATED}-unset}"`

/** The process-wide names the settings registered so far, read through the production registry key. */
function registeredNames(): string[] {
  return [...reloadSafeRegistry(SERVICE_SECRETS_REGISTRY, () => new Set<string>())]
}

/** The whole text a readable stream yields until it ends. */
async function streamText(stream: Readable): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString("utf8")
}

test("every variable the service tables name is removed and every other variable kept, in order", () => {
  applyFactoryConfig(parseFactoryConfig(ALL_SERVICES))
  const environment = Object.fromEntries([
    ["PATH", "/usr/bin"],
    [GITHUB_SECRET, FAKE_TOKEN],
    [UNRELATED, KEPT],
    [GITLAB_SECRET, FAKE_TOKEN],
    [AZURE_SECRET, FAKE_TOKEN],
    [JIRA_SECRET, FAKE_TOKEN],
    [JIRA_EMAIL, "someone@example.test"],
    ["HOME", "/home/someone"],
  ])
  expect(Object.entries(withoutServiceSecrets(environment))).toEqual([
    ["PATH", "/usr/bin"],
    [UNRELATED, KEPT],
    ["HOME", "/home/someone"],
  ])
  expect(environment[GITHUB_SECRET]).toBe(FAKE_TOKEN)
})

test("a second repository's settings add their names and keep the earlier ones", () => {
  applyFactoryConfig(parseFactoryConfig(ALL_SERVICES))
  applyFactoryConfig(parseFactoryConfig(`[github]\ntoken_env = "${SECOND_REPOSITORY_SECRET}"\n`))
  applyFactoryConfig(parseFactoryConfig(""))
  const environment = Object.fromEntries([
    [GITHUB_SECRET, FAKE_TOKEN],
    [SECOND_REPOSITORY_SECRET, FAKE_TOKEN],
    [UNRELATED, KEPT],
  ])
  expect(withoutServiceSecrets(environment)).toEqual(Object.fromEntries([[UNRELATED, KEPT]]))
})

test("settings that name no service register nothing and leave an environment exactly as it was", () => {
  const before = registeredNames()
  applyFactoryConfig(parseFactoryConfig('base_branch = "main"\n'))
  expect(registeredNames()).toEqual(before)
  const environment = Object.fromEntries([
    ["PATH", "/usr/bin"],
    [UNRELATED, KEPT],
    ["UNSET", undefined],
  ])
  expect(Object.entries(withoutServiceSecrets(environment))).toEqual(Object.entries(environment))
})

test("a gate command never sees a service token, while the host itself still reads it", async () => {
  applyFactoryConfig(parseFactoryConfig(ALL_SERVICES))
  const directory = await scratch()
  const result = await withEnv({ [GITHUB_SECRET]: FAKE_TOKEN, [UNRELATED]: KEPT }, async () => {
    const gate = await runShell(directory, PROBE)
    expect(hostEnvironment()[GITHUB_SECRET]).toBe(FAKE_TOKEN)
    return gate
  })
  expect(result).toEqual({ code: 0, output: `unset|${KEPT}` })
})

test("a gate command sees the same variable when no settings name it", async () => {
  const directory = await scratch()
  const unnamed = "MAKINA_SECRETS_TEST_UNNAMED_TOKEN"
  const result = await withEnv({ [unnamed]: FAKE_TOKEN }, () =>
    runShell(directory, `printf '%s' "\${${unnamed}-unset}"`),
  )
  expect(result).toEqual({ code: 0, output: FAKE_TOKEN })
})

test("a role process never receives a service token its spawner's environment holds", async () => {
  applyFactoryConfig(parseFactoryConfig(ALL_SERVICES))
  const directory = await scratch()
  const child = spawnRoleProcess(BASH_PROGRAM, ["-c", PROBE], {
    cwd: directory,
    env: Object.fromEntries([
      [GITHUB_SECRET, FAKE_TOKEN],
      [UNRELATED, KEPT],
    ]),
  })
  child.stdin.end()
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve))
  const output = await streamText(child.stdout)
  expect(await exited).toBe(0)
  expect(output).toBe(`unset|${KEPT}`)
})
