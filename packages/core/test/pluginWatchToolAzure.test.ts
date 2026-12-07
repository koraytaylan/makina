/** The `watch` tool over an Azure DevOps source: proven against Azure Boards, saved with its states and started. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { captureEnv } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { withFakeAzureBoards } from "./fakeAzureBoards.ts"
import { TOKEN } from "./sourceJiraFixture.ts"
import {
  AZURE_TOKEN_VARIABLE,
  savedSettings,
  watchTool,
  writeSettings,
} from "./watchToolFixture.ts"

/** The Azure DevOps project the fixture reads work items from. */
const AZURE_PROJECT = "Widgets"

const scratch = scratchDirectories("makina-watch-tool-azure-")
const restoreEnv = captureEnv(["XDG_STATE_HOME"])
let root = ""

beforeEach(async () => {
  root = await scratch()
  await initTestRepository(root)
})

afterEach(() => {
  restoreEnv()
})

test("an Azure DevOps source is listed by its tags, saved with its states and started", async () => {
  await withFakeAzureBoards({ project: AZURE_PROJECT, token: TOKEN }, async (azure) => {
    const before = await writeSettings(
      root,
      "[azure]",
      `token_env = "${AZURE_TOKEN_VARIABLE}"`,
      `api_url = "${azure.connection.apiUrl}"`,
      `project = "${AZURE_PROJECT}"`,
    )
    const taken = azure.addWorkItem({ title: "Taken", tags: ["makina"] })
    azure.addWorkItem({ title: "Left", tags: ["other"] })
    const { call, requests } = watchTool(root)
    const source = {
      kind: "azure",
      approve: "manual",
      labels: ["makina"],
      started: "Active",
      done: "Closed",
    }
    const checked = await call({ action: "check", source })
    expect(checked.value).toMatchObject({
      ok: true,
      settings: "not saved",
      selects: `Azure DevOps work items of ${AZURE_PROJECT} tagged "makina"`,
      items: 1,
      keys: [String(taken)],
    })
    expect(await savedSettings(root)).toBe(before)
    const started = await call({ action: "start", source })
    expect(started.value).toMatchObject({ ok: true, started: true, settings: "saved" })
    expect(requests).toHaveLength(1)
    expect(await savedSettings(root)).toBe(
      `${before}\n[source]\nkind = "azure"\napprove = "manual"\nstarted = "Active"\ndone = "Closed"\nlabels = ["makina"]\n`,
    )
  })
})

test("an Azure DevOps source whose state or tag key the settings refuse writes nothing and starts nothing", async () => {
  const before = await writeSettings(root, "[azure]", `token_env = "${AZURE_TOKEN_VARIABLE}"`)
  const { call, requests } = watchTool(root)
  const jql = await call({
    action: "start",
    source: { kind: "azure", approve: "manual", jql: "x" },
  })
  expect(jql.failed).toBe(true)
  expect(jql.value.error).toContain("jql")
  const github = await call({
    action: "start",
    source: { kind: "github", approve: "manual", labels: ["makina"], done: "Closed" },
  })
  expect(github.failed).toBe(true)
  expect(requests).toHaveLength(0)
  expect(await savedSettings(root)).toBe(before)
})
