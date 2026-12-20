import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, mkdtemp } from "node:fs/promises"
import { join } from "node:path"
import { readAutoResumeMarker } from "@makina/core/backgroundRun.ts"
import { acquireSelfRepairLock } from "@makina/core/checkpointLock.ts"
import { STOP_PLAN_COMMAND_TEXT } from "@makina/core/commandText.ts"
import type { DirectWorkflows } from "@makina/core/directWorkflows.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { noop } from "@makina/core/noop.ts"
import { startMakina } from "@makina/core/plugin.ts"
import type { MakinaHost } from "@makina/core/pluginContract.ts"
import { REPORT_FRAME } from "@makina/core/sessionActivity.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { removeFixtures } from "@makina/core/test/execution.ts"
import { mathRepository } from "@makina/core/test/planFixture.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import { neutralView } from "./neutralSession.ts"
import { PlanningApi } from "./planningApi.ts"
import { makinaHost } from "./pluginHooks.ts"
import {
  cleanUpCommandFixtures,
  disposers,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { eventually, unloadFixtureRun } from "./pluginImplementationScenarios.ts"
import { ACCEPT_REPAIR } from "./repairSessionHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
const planningRoots: string[] = []
afterEach(async () => {
  await cleanUpCommandFixtures()
  await removeFixtures(planningRoots.splice(0))
})

/** A plugin instance over `api` whose host binds the direct workflows, recording each unbind. */
async function directInstance(
  api: SessionApi,
  directory: string,
  capabilities: Partial<MakinaHost> = {},
) {
  const { host, tools } = makinaHost(api, directory)
  const bound: DirectWorkflows[] = []
  const events: string[] = []
  const unload = await startMakina({
    ...host,
    ...capabilities,
    bindDirectWorkflows: (workflows) => {
      bound.push(workflows)
      return () => {
        events.push("unbound")
      }
    },
  })
  let unloading: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    unloading ??= unload()
    return unloading
  }
  disposers.add(dispose)
  const [direct] = bound
  if (!direct) {
    throw new Error("direct workflows were not bound")
  }
  return { direct, tools, events, dispose }
}

test("a direct implementation start returns once admitted and the run reports when it settles", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct } = await directInstance(neutralView(api), root)
  const started = await direct.startImplementation({ sessionId: "parent", plan: "1" })
  expect(started.failed).toBeUndefined()
  expect(started.started).toBe(true)
  expect(started.content).toStartWith("Makina implementation started in the background for")
  expect(await api.waitForReportContaining("completed: plan 0001-result")).toStartWith(REPORT_FRAME)
})

test("a direct repair is refused while the plan's automatic repair is live, before any session", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct } = await directInstance(neutralView(api), root)
  const release = await acquireSelfRepairLock(root, RESULT_SLUG)
  try {
    expect(await direct.startRepair({ sessionId: "parent", target: RESULT_SLUG })).toEqual({
      content: `Makina repair refused: ${RESULT_SLUG} has a live run or automatic repair; stop it with /${STOP_PLAN_COMMAND_TEXT.name} ${RESULT_SLUG} before repairing it`,
      failed: true,
    })
  } finally {
    await release()
  }
  expect(api.children).toEqual([])
  expect(api.reports).toEqual([])
})

test("a second direct repair in the conversation is refused, and unload drains the first one's report", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct, events, dispose } = await directInstance(neutralView(api), root)
  const spawned = Promise.withResolvers<void>()
  const hold = Promise.withResolvers<void>()
  api.onRepair = async () => {
    spawned.resolve()
    await hold.promise
  }
  expect(await direct.startRepair({ sessionId: "parent", target: RESULT_SLUG })).toEqual({
    content: `Repairing ${RESULT_SLUG}; its verified outcome arrives as a summary.`,
    started: true,
  })
  await within(spawned.promise, "the repair's start", STEP_WAIT_MS)
  expect(await direct.startRepair({ sessionId: "parent", target: RESULT_SLUG })).toEqual({
    content: "Makina repair refused: a repair is already pending in this conversation",
    failed: true,
  })
  hold.resolve()
  await dispose()
  // The held repair settled and reported before the unbind ran.
  expect(api.reports).toHaveLength(1)
  expect(events).toEqual(["unbound"])
})

test("direct planning refuses an empty objective, and a hand-back with no pending restatement, without any session", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct } = await directInstance(neutralView(api), root, {
    planningAsk: () => Promise.resolve(undefined),
  })
  expect(await direct.requestRestatement({ sessionId: "parent", objective: "  " })).toEqual({
    content: "Makina planning refused: an objective is required",
    failed: true,
  })
  expect(
    await direct.startRestatedPlanning({ sessionId: "parent", objective: "Build math" }),
  ).toEqual({
    content: "Makina planning refused: no restated goal is pending in this conversation",
    failed: true,
  })
  expect(direct.planningStatus("parent")).toBeUndefined()
  expect(api.children).toEqual([])
})

test("a restatement is requested in the chat, and its hand-back refuses on a host with no dialog port", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct } = await directInstance(neutralView(api), root)
  expect(await direct.requestRestatement({ sessionId: "parent", objective: "option 2" })).toEqual({
    content: "Planning: this chat restates option 2 first, then plans it",
    started: true,
  })
  expect(api.parentPrompts).toEqual([expect.stringContaining('action="direct"')])
  expect(
    await direct.startRestatedPlanning({ sessionId: "parent", objective: "Build option 2" }),
  ).toEqual({
    content: "Makina planning refused: this host asks no planning decisions",
    failed: true,
  })
  expect(api.children).toEqual([])
})

test("the plan tool's direct action starts a planning only as the chat's hand-back of a pending restatement", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct, tools } = await directInstance(neutralView(api), root)
  const plan = tools.get("plan")
  if (!plan) {
    throw new Error("the plan tool was not registered")
  }
  const execution = { [SESSION_ID_FIELD]: "parent", signal: new AbortController().signal }
  const unpending = await plan.execute({ action: "direct", objective: "Build math" }, execution)
  expect(unpending.content).toContain("no restated goal is pending in this conversation")
  await direct.requestRestatement({ sessionId: "parent", objective: "option 2" })
  const unasked = await plan.execute({ action: "direct", objective: "Build option 2" }, execution)
  expect(unasked.content).toContain("this host asks no planning decisions")
  expect(api.children).toEqual([])
})

test("unload stops direct planning waiting on a dialog that never settles, reports it, then unbinds", async () => {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const planningRoot = await mkdtemp(join(fixtureScratchRoot(), "direct-planning-"))
  planningRoots.push(planningRoot)
  await mathRepository(planningRoot, 'base_branch = "main"\nconcurrency = 1\n')
  const api = new PlanningApi(planningRoot)
  api.discoveryReplies.push(
    JSON.stringify({
      slug: "math-tools",
      plans: [{ slug: "math-core", objective: "Provide integer addition", dependsOn: [] }],
      decisions: [{ question: "Width?", header: "Width", options: ["32", "64"], recommended: 0 }],
    }),
  )
  const asking = Promise.withResolvers<void>()
  const { direct, events, dispose } = await directInstance(neutralView(api), planningRoot, {
    planningAsk: () => {
      asking.resolve()
      return new Promise(noop)
    },
  })
  expect(await direct.requestRestatement({ sessionId: "main", objective: "Build math" })).toEqual({
    content: "Planning: this chat restates Build math first, then plans it",
    started: true,
  })
  const started = await direct.startRestatedPlanning({ sessionId: "main", objective: "Build math" })
  expect(started).toEqual({ content: "Planning started: Build math" })
  await within(asking.promise, "the planning's first question", STEP_WAIT_MS)
  expect(direct.planningStatus("main")).toEqual({ phase: "deciding" })
  await direct.requestRestatement({ sessionId: "main", objective: "Again" })
  expect(await direct.startRestatedPlanning({ sessionId: "main", objective: "Again" })).toEqual({
    content: "Makina planning refused: planning is already active in this conversation",
    failed: true,
  })
  await dispose()
  const reports = api.prompts.filter((text) => text.startsWith(REPORT_FRAME))
  expect(reports).toEqual([
    expect.stringContaining("Planning stopped before a planning branch was ready"),
  ])
  expect(direct.planningStatus("main")).toBeUndefined()
  expect(events).toEqual(["unbound"])
})

test("a failed direct binding removes the installed tools and fails the setup", async () => {
  await repository()
  const { host, tools } = makinaHost(neutralView(new CommandSessions(() => root)), root)
  const failing: MakinaHost = {
    ...host,
    bindDirectWorkflows: () => {
      throw new Error("binding unavailable")
    },
  }
  await expect(startMakina(failing)).rejects.toThrow("binding unavailable")
  expect(tools.size).toBe(0)
})

const DIRECT_CALLING = { toolCalling: "direct" } as const

/** Role children the host must never create: any child off the conversation. */
function strayRoles(api: CommandSessions): Record<string, unknown>[] {
  return api.children.filter((child) => child[PARENT_ID_KEY] !== "parent")
}

test("a direct-calling host implements a plan with every role parented on the conversation", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct } = await directInstance(neutralView(api), root, DIRECT_CALLING)
  const started = await direct.startImplementation({ sessionId: "parent", plan: "1" })
  expect(started.started).toBe(true)
  await api.waitForReportContaining("completed: plan 0001-result")
  expect(api.children.length).toBeGreaterThan(0)
  expect(strayRoles(api)).toEqual([])
})

test("a direct-calling host resumes an unloaded run and reports its stages", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const first = await directInstance(neutralView(api), root, DIRECT_CALLING)
  api.onDevelop = unloadFixtureRun
  await first.direct.startImplementation({ sessionId: "parent", plan: "1" })
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) !== undefined)).toBe(true)
  await first.dispose()
  api.onDevelop = undefined
  const stages: string[] = []
  await directInstance(neutralView(api), root, {
    ...DIRECT_CALLING,
    onTaskStage: (event) => {
      if (!("agent" in event)) {
        stages.push(event.stage)
      }
    },
  })
  await api.waitForReportContaining("completed: plan 0001-result")
  expect(strayRoles(api)).toEqual([])
  expect(stages).toEqual(expect.arrayContaining(["setup", "develop", "teardown", "done"]))
})

test("a direct-calling host repairs with every role parented on the conversation and reports the verified outcome", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct } = await directInstance(neutralView(api), root, DIRECT_CALLING)
  api.repairWorker = (role) => {
    if (role === "reviewer") {
      return Promise.resolve(
        JSON.stringify({ ...JSON.parse(ACCEPT_REPAIR), targets: [RESULT_SLUG] }),
      )
    }
    return Promise.resolve(completeReport("Repaired"))
  }
  const started = await direct.startRepair({ sessionId: "parent", target: RESULT_SLUG })
  expect(started.started).toBe(true)
  const report = await api.waitForReportContaining("Repair verified")
  expect(report).toContain("Repair journal:")
  expect(strayRoles(api)).toEqual([])
})
