/** What the `watch` tool's tests share: the tool over a fixture repository and its settings file. */
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { factoryConfigPath } from "../src/config.ts"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { unlessMissing } from "../src/fsPath.ts"
import type { MakinaToolResult } from "../src/pluginContract.ts"
import { watchToolDefinition } from "../src/pluginWatchTool.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { WatchRequest } from "../src/watchCommand.ts"
import { withEnv } from "./env.ts"
import type { FakeJira } from "./fakeJira.ts"
import { EMAIL, TOKEN } from "./sourceJiraFixture.ts"

/** The conversation every call comes from. */
const SESSION = "main-session"
/** The variables the fixture settings name for each service's account and token. */
const JIRA_EMAIL_VARIABLE = "JIRA_EMAIL"
const JIRA_TOKEN_VARIABLE = "JIRA_TOKEN"
const GITHUB_TOKEN_VARIABLE = "GITHUB_TOKEN"
const AZURE_TOKEN_VARIABLE = "AZURE_DEVOPS_TOKEN"
const VARIABLES = {
  [JIRA_EMAIL_VARIABLE]: EMAIL,
  [JIRA_TOKEN_VARIABLE]: TOKEN,
  [GITHUB_TOKEN_VARIABLE]: TOKEN,
  [AZURE_TOKEN_VARIABLE]: TOKEN,
}
const JQL = "project = ABC AND labels = makina AND statusCategory != Done"
const JIRA_SOURCE = { kind: "jira", approve: "manual", jql: JQL }
/** What the fixture's watch command answers a start with. */
const STARTED = "Makina watch started: it takes Jira items."

/** A tool call's execution in the fixture's conversation. */
function execution() {
  return { [SESSION_ID_FIELD]: SESSION, signal: new AbortController().signal }
}

/** The tool over `root`, a watch command that answers `answer`, and every request that command got. */
function watchTool(root: string, answer: MakinaToolResult = { content: STARTED, started: true }) {
  const requests: WatchRequest[] = []
  const logs: string[] = []
  const definition = watchToolDefinition({
    api: { get: () => Promise.resolve({ directory: root }) } as unknown as SessionApi,
    log: (line) => logs.push(line),
    direct: {
      watch: (request) => {
        requests.push(request)
        return Promise.resolve(answer)
      },
    },
  })
  const call = async (input: unknown) => {
    const result = await withEnv(VARIABLES, () => definition.execute(input, execution()))
    return { ...result, value: JSON.parse(result.content) as Record<string, unknown> }
  }
  return { definition, call, requests, logs }
}

/** The lines of a settings file that reach `jira`. */
function jiraTable(jira: FakeJira): string[] {
  const table = ["[jira]", `site = "${jira.url}"`, `deployment = "${jira.deployment}"`]
  if (jira.deployment === "cloud") {
    table.push(`email_env = "${JIRA_EMAIL_VARIABLE}"`)
  }
  return [...table, `token_env = "${JIRA_TOKEN_VARIABLE}"`]
}

/** Write `lines` as `root`'s settings file; the text written. */
async function writeSettings(root: string, ...lines: string[]): Promise<string> {
  const text = `${lines.join("\n")}\n`
  await mkdir(dirname(factoryConfigPath(root)), { recursive: true })
  await writeFile(factoryConfigPath(root), text)
  return text
}

/** `root`'s settings file as it is now, or undefined when there is none. */
function savedSettings(root: string): Promise<string | undefined> {
  return unlessMissing(readFile(factoryConfigPath(root), "utf8"))
}

export {
  AZURE_TOKEN_VARIABLE,
  execution,
  GITHUB_TOKEN_VARIABLE,
  JIRA_EMAIL_VARIABLE,
  JIRA_SOURCE,
  JIRA_TOKEN_VARIABLE,
  JQL,
  jiraTable,
  SESSION,
  STARTED,
  savedSettings,
  watchTool,
  writeSettings,
}
