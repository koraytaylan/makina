import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { PLAN_COMMAND_NAME } from "@makina/core/commandText.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { journalRoot } from "@makina/core/journalOpen.ts"
import { assignEnv, withEnv, withStateHome } from "@makina/core/test/env.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { journalOfType } from "@makina/core/test/journalFixture.ts"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  COMMAND_STATE_PREFIX,
  cleanUpCommandFixtures,
  command,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  admissionTrace,
  notAdmitted,
  planningOwnerRegistered,
  runCommand,
} from "./pluginImplementationScenarios.ts"

/** The journal folder a failure report points at. */
const JOURNAL_FOLDER = /A full record of this is in (?<folder>.+?)\. To have it analyzed/u

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

test("a later plan command refused before begin keeps an admitted request's attachments and owner", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { commands, tools, dispose } = await command(api)
  const plan = tools.get("plan")
  if (!plan) {
    throw new Error("planning tool missing")
  }
  const goal = { uri: "file:///source/goal.md" }
  try {
    await runCommand(commands, PLAN_COMMAND_NAME, {
      text: `/${PLAN_COMMAND_NAME} add math`,
      files: [goal],
    })
    expect(api.parentPrompts).toHaveLength(1)
    api.failParentLookup = true
    await runCommand(commands, PLAN_COMMAND_NAME, { text: `/${PLAN_COMMAND_NAME} add more math` })
    expect(api.lastNotice()).toBe("Makina plan authoring failed: host session lookup unavailable")
    api.failParentLookup = false
    expect(planningOwnerRegistered("parent")).toBe(true)
    const output = await plan.execute({ action: "discover", objective: "add math" }, {
      [SESSION_ID_FIELD]: "parent",
      signal: new AbortController().signal,
      progress: () => Promise.resolve(),
    } as unknown as ToolContext)
    expect(JSON.parse(String(output.content)).ok).toBe(true)
    // The admitted request's attachments still reach its discovery architect.
    expect(api.childInputs.map((input) => input.files)).toContainEqual([goal])
  } finally {
    await dispose()
  }
})

test("a rejected background run delivers a failure report that names its plan", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  const checkpoint = join(root, ".makina/factory", RESULT_SLUG, "state.json")
  // A directory in the checkpoint's place makes the next checkpoint write, and so the run, reject.
  api.onDevelop = async () => {
    api.onDevelop = undefined
    await rm(checkpoint, { force: true })
    await mkdir(checkpoint)
  }
  expect(await executeFactory(tool)).toStartWith("Makina factory failed: ")
  const report = await api.waitForReport()
  expect(report).toContain(`Makina factory failed for docs/plans/${RESULT_SLUG}: `)
  // The report names the instance's journal, which holds the failure the message only summarizes.
  const directory = JOURNAL_FOLDER.exec(report)?.groups?.folder
  expect(directory).toStartWith(journalRoot())
  const failures = await journalOfType(directory ?? "", "failure")
  expect(failures.map((failure) => failure.where)).toContain("run")
})

test("a cancelled implement or repair tool abandons a hung session lookup at once", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool, tools } = await command(api)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const implementCall = new AbortController()
  api.hangParentLookup = () => implementCall.abort(new Error("tool call cancelled"))
  // The default test timeout is far below the host lookup bound, so only cancellation settles it.
  expect(await executeFactory(tool, { signal: implementCall.signal })).toBe(
    "Makina factory report:\n\nstopped safely before starting: implementation was interrupted",
  )
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
  const repair = tools.get("repair")
  if (!repair) {
    throw new Error("repair tool missing")
  }
  const repairCall = new AbortController()
  api.hangParentLookup = () => repairCall.abort(new Error("tool call cancelled"))
  const result = await repair.execute({ plan: "1" }, {
    [SESSION_ID_FIELD]: "parent",
    signal: repairCall.signal,
    progress: () => Promise.resolve(),
  } as unknown as ToolContext)
  expect(JSON.parse(String(result.content))).toMatchObject({ ok: false })
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test("a plan command refused before admission keeps the conversation's retained discovery", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { commands, tools } = await command(api)
  const plan = tools.get("plan")
  if (!plan) {
    throw new Error("planning tool missing")
  }
  const execute = async (
    input: unknown,
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> => {
    const output = await plan.execute(input, {
      [SESSION_ID_FIELD]: "parent",
      signal: new AbortController().signal,
      progress: () => Promise.resolve(),
    } as unknown as ToolContext)
    return JSON.parse(String(output.content))
  }
  const discovered = await execute({ action: "discover", objective: "add math" })
  expect(discovered.ok).toBe(true)
  const discoveryChildren = api.children.length
  api.failParentLookup = true
  await runCommand(commands, PLAN_COMMAND_NAME, { text: `/${PLAN_COMMAND_NAME} add math` })
  expect(api.lastNotice()).toContain(
    "Makina plan authoring failed: host session lookup unavailable",
  )
  api.failParentLookup = false
  const authored = await execute({ action: "author", slug: "", plans: [] })
  expect(authored.ok).toBe(false)
  expect(authored.error).not.toContain("run discovery from the main chat before authoring")
  // The retained run answers a repeated discovery without admitting another architect.
  expect(await execute({ action: "discover", objective: "add math" })).toEqual(discovered)
  expect(api.children).toHaveLength(discoveryChildren)
})

test("the env helpers restore set and unset variables and remove the state home on failure", async () => {
  const name = "MAKINA_TEST_WITH_ENV"
  const previousStateHome = hostEnvironment().XDG_STATE_HOME
  assignEnv(name, "original")
  let seen = ""
  try {
    await expect(
      withStateHome(COMMAND_STATE_PREFIX, (stateHome) => {
        seen = stateHome
        return withEnv({ [name]: undefined }, () => {
          expect(hostEnvironment().XDG_STATE_HOME).toBe(stateHome)
          expect(hostEnvironment()[name]).toBeUndefined()
          return Promise.reject(new Error("boom"))
        })
      }),
    ).rejects.toThrow("boom")
    expect(hostEnvironment()[name]).toBe("original")
    expect(hostEnvironment().XDG_STATE_HOME).toBe(previousStateHome)
    expect(seen).not.toBe("")
    expect(await pathPresent(seen)).toBe(false)
  } finally {
    assignEnv(name, undefined)
  }
})

test("a folder outside Git loads without an auto-resume skip diagnostic, since Git's own failure there is the expected skip", async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const outside = await mkdtemp(join(fixtureScratchRoot(), "makina-outside-"))
  const logs: string[] = []
  try {
    const { dispose } = await command(new CommandSessions(() => root), true, undefined, {
      directory: outside,
      setup: { log: (message: string) => logs.push(message) },
    })
    // Unload drains the held auto-resume pass before the log is read.
    await dispose()
    expect(logs.filter((line) => line.startsWith("auto-resume skipped for"))).toEqual([])
  } finally {
    await removeFixtures([outside])
  }
})
