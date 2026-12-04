import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  backgroundRunKey,
  backgroundRunOutcome,
  readAutoResumeMarker,
} from "@makina/core/backgroundRun.ts"
import {
  APPROVE_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  INIT_COMMAND_TEXT,
  PLAN_COMMAND_NAME,
  REPAIR_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  WATCH_COMMAND_TEXT,
} from "@makina/core/commandText.ts"
import { PARENT_ID_KEY, PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { startMakina } from "@makina/core/plugin.ts"
import { INIT_MOVE_UNAVAILABLE_REFUSAL } from "@makina/core/pluginCommands.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { anchorTitle } from "../src/locationAnchor.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import { neutralView } from "./neutralSession.ts"
import { makinaHost } from "./pluginHooks.ts"
import {
  ANCHOR_POLL_MS,
  ANCHOR_POLLS,
  cleanUpCommandFixtures,
  command,
  disposers,
  executeFactory,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  admissionTrace,
  eventually,
  interruptedRun,
  notAdmitted,
  resumedOutcome,
  resumeNotice,
  runCommand,
} from "./pluginImplementationScenarios.ts"

/** What only a role session's own milestones say. */
const ROLE_CHATTER = /started on|finished|ACCEPT/u

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

test("an invalid auto-resume target is labelled a refusal, not a failure", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  await writeFile(join(root, ".makina/factory.toml"), "concurrency = = 2\n")
  await command(api)
  expect(await eventually(() => resumeNotice(api) !== undefined)).toBe(true)
  expect(resumeNotice(api)).toContain("auto-resume refused: factory.toml is not valid TOML")
  // A refusal keeps the marker with one reload attempt spent, so a corrected plan resumes.
  expect(readAutoResumeMarker(root, RESULT_SLUG)).toMatchObject({
    attempts: 2,
    reason: "plugin unloaded",
  })
})

test.each([
  { plan: "docs/plans/missing", config: undefined, cause: "plan directory not found" },
  { plan: "1", config: "concurrency = = 2\n", cause: "factory.toml is not valid TOML" },
])("the factory tool refuses before admission: $cause", async ({ plan, config, cause }) => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  if (config !== undefined) {
    await writeFile(join(root, ".makina/factory.toml"), config)
  }
  const report = await executeFactory(tool, { input: { plan } })
  expect(report).toStartWith(`Makina factory refused to start: ${cause}`)
  expect(await admissionTrace(api)).toEqual(notAdmitted(before))
})

test.each([
  { plan: "docs/plans/missing", config: undefined },
  { plan: "1", config: "concurrency = = 2\n" },
])("a refused factory start answers as a failed result: $plan", async ({ plan, config }) => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  if (config !== undefined) {
    await writeFile(join(root, ".makina/factory.toml"), config)
  }
  const result = await tool.execute({ plan }, {
    [SESSION_ID_FIELD]: "parent",
    signal: new AbortController().signal,
    progress: () => Promise.resolve(),
  } as unknown as ToolContext)
  expect(result).toMatchObject({ failed: true })
  expect(result.content).toStartWith("Makina factory refused to start:")
})

test("failed command admission cannot start a hidden factory run", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  api.failAdmission = true
  const { command: implement } = await command(api)
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: "1" },
    delivery: "steer",
  } as never)
  expect(api.lastNotice()).toContain(
    "Makina implementation handoff failed: prompt admission unavailable",
  )
  expect(api.children).toEqual([])
  expect(await api.context({ [SESSION_ID_FIELD]: "parent" })).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test.each([{}, { plan: "" }, { plan: 1 }])(
  "factory tool refuses malformed input %j",
  async (input) => {
    await repository()
    const api = new CommandSessions(() => root)
    const { tool } = await command(api)
    expect(await executeFactory(tool, { input })).toBe(
      "Makina factory refused to start: plan is required",
    )
    expect(api.children).toEqual([])
  },
)

test("an already interrupted factory tool does not start work or mutate Git", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  const controller = new AbortController()
  controller.abort()
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  expect(await executeFactory(tool, { signal: controller.signal })).toContain(
    "stopped safely before starting",
  )
  expect(api.children).toEqual([])
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
})

test("a tool-call interruption does not abort the background run or discard its landing", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  const controller = new AbortController()
  api.onDevelop = () => controller.abort()
  expect(await executeFactory(tool, { signal: controller.signal })).toContain(
    "completed: plan 0001-result",
  )
  const state = await Bun.file(join(root, ".makina/factory/0001-result/state.json")).json()
  expect(state.phase).toBe("landed")
  expect(state.tasks.result.stage).toBe("done")
})

test("a background implementation run holds a location anchor that parents its roles and takes their chatter until it settles", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { tool } = await command(api)
  let heldWhileRunning = false
  api.onDevelop = async () => {
    await pollUntil(() => api.anchorPrompts.length === 1, {
      attempts: ANCHOR_POLLS,
      intervalMs: ANCHOR_POLL_MS,
    })
    heldWhileRunning = api.anchorInterrupts.length === 0 && api.removedAnchors.length === 0
  }
  expect(await executeFactory(tool)).toContain("completed: plan 0001-result")
  await api.waitForReportContaining("completed: plan 0001-result")
  expect(heldWhileRunning).toBe(true)
  // The anchor inherits the invoking session's location and model; it names no location of its own.
  expect(api.anchors).toMatchObject([
    {
      [PARENT_ID_KEY]: "parent",
      title: anchorTitle(RESULT_SLUG),
      model: { [PROVIDER_ID_KEY]: "test", id: "chosen" },
    },
  ])
  expect(api.anchorInterrupts).toEqual(["anchor-1"])
  // The released anchor is kept: it is the parent of the run's role sessions.
  expect(api.removedAnchors).toEqual([])
  expect(api.children.length).toBeGreaterThan(0)
  expect(api.children.map((child) => child[PARENT_ID_KEY])).toEqual(
    api.children.map(() => "anchor-1"),
  )
  // What a role did goes to the anchor; the conversation gets one line per task stage, and a
  // gate sweep's line carries its count, never its output.
  const sent = api.notices.map((notice): [string, string] => [
    String(notice[SESSION_ID_FIELD]),
    String(notice.description),
  ])
  expect(sent).toContainEqual(["parent", "Task result: 2 gates passed."])
  expect(sent).toContainEqual([
    "anchor-1",
    "Developer: 0101-result started on test/chosen (child-1).",
  ])
  expect(sent).toContainEqual(["anchor-1", "Task result: ACCEPT (0 findings)."])
  expect(sent.filter(([session, text]) => session === "parent" && ROLE_CHATTER.test(text))).toEqual(
    [],
  )
  expect(api.lastNotice() ?? "").not.toContain("could not keep this location loaded")
})

test("an auto-resumed run holds a new location anchor and releases it before its final report", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  await interruptedRun(api)
  const interruptedOutcome = backgroundRunOutcome(backgroundRunKey(root, RESULT_SLUG))
  await command(api)
  const resumed = await resumedOutcome(interruptedOutcome)
  expect(await resumed).toContain("completed: plan 0001-result")
  await api.waitForReportContaining("completed: plan 0001-result")
  const title = anchorTitle(RESULT_SLUG)
  expect(api.anchors.map((anchor) => anchor.title)).toEqual([title, title])
  expect(api.anchorInterrupts).toEqual(["anchor-1", "anchor-2"])
  expect(api.removedAnchors).toEqual([])
  expect(api.releasedAnchorsAtReports).toEqual([api.anchorInterrupts.length])
})

test("a host that can neither move a session nor anchor a location registers every tool before every command and still reports a run", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { host, registrations, tools, commands } = makinaHost(neutralView(api), root)
  disposers.add(await startMakina(host))
  expect(registrations).toEqual([
    "tool validate_plan",
    "tool plan",
    "tool config",
    "tool implement",
    "tool watch",
    "tool repair",
    "tool repair_feedback",
    `command ${INIT_COMMAND_TEXT.name}`,
    `command ${IMPLEMENT_COMMAND_NAME}`,
    `command ${PLAN_COMMAND_NAME}`,
    `command ${APPROVE_COMMAND_NAME}`,
    `command ${REPAIR_COMMAND_NAME}`,
    `command ${STOP_PLAN_COMMAND_TEXT.name}`,
    `command ${WATCH_COMMAND_TEXT.name}`,
  ])
  const implement = tools.get("implement")
  if (!implement) {
    throw new Error("factory tool missing")
  }
  expect(await executeFactory(implement)).toContain("completed: plan 0001-result")
  await api.waitForReportContaining("completed: plan 0001-result")
  expect(api.anchors).toEqual([])
  expect(api.notices.map((notice) => String(notice.description))).not.toContainEqual(
    expect.stringContaining("could not keep this location loaded"),
  )
  const head = await revParse(root, "HEAD")
  await runCommand(commands, INIT_COMMAND_TEXT.name, { text: `/${INIT_COMMAND_TEXT.name} fresh` })
  expect(api.lastNotice()).toBe(`Makina initialization failed: ${INIT_MOVE_UNAVAILABLE_REFUSAL}`)
  expect(existsSync(join(root, "fresh"))).toBe(false)
  expect(await revParse(root, "HEAD")).toBe(head)
})

test("unload removes every tool it installed, after the runs have drained", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { host, tools } = makinaHost(neutralView(api), root)
  const unload = await startMakina(host)
  expect(tools.size).toBeGreaterThan(0)
  await unload()
  expect([...tools.keys()]).toEqual([])
})
