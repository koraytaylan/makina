import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdir, mkdtemp } from "node:fs/promises"
import { join } from "node:path"
import { readAutoResumeMarker } from "../src/backgroundRun.ts"
import { acquireSelfRepairLock } from "../src/checkpointLock.ts"
import { STOP_PLAN_COMMAND_TEXT } from "../src/commandText.ts"
import type { DirectWorkflows } from "../src/directWorkflows.ts"
import { fixtureScratchRoot } from "../src/execution.ts"
import { noop } from "../src/noop.ts"
import { startMakina } from "../src/plugin.ts"
import type { MakinaHost } from "../src/pluginContract.ts"
import { REPORT_FRAME } from "../src/sessionActivity.ts"
import type { SessionApi } from "../src/sessions.ts"
import { CommandSessions, REPAIR_ORCHESTRATOR_TITLE, RESULT_SLUG } from "./commandSessions.ts"
import { completeReport } from "./developerReport.ts"
import { removeFixtures } from "./execution.ts"
import { neutralView } from "./neutralSession.ts"
import { mathRepository } from "./planFixture.ts"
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
  const { direct, tools } = await directInstance(neutralView(api), root)
  api.taskTool = tools.get("task")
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
    content: `Makina repair started for ${RESULT_SLUG}.`,
    started: true,
  })
  await spawned.promise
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

test("direct planning refuses an empty objective without any session", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct } = await directInstance(neutralView(api), root)
  const ask = () => Promise.resolve(undefined)
  expect(await direct.startPlanning({ sessionId: "parent", objective: "  ", ask })).toEqual({
    content: "Makina planning refused: an objective is required",
    failed: true,
  })
  expect(direct.planningStatus("parent")).toBeUndefined()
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
  const { direct, events, dispose } = await directInstance(neutralView(api), planningRoot)
  const asking = Promise.withResolvers<void>()
  const started = await direct.startPlanning({
    sessionId: "main",
    objective: "Build math",
    ask: () => {
      asking.resolve()
      return new Promise(noop)
    },
  })
  expect(started).toEqual({ content: "Planning started: Build math" })
  await asking.promise
  expect(direct.planningStatus("main")).toEqual({ phase: "deciding" })
  expect(
    await direct.startPlanning({
      sessionId: "main",
      objective: "Again",
      ask: () => Promise.resolve(undefined),
    }),
  ).toEqual({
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

const HOST_DRIVEN = { toolCalling: "direct", drivesStages: true } as const
const TASK_ORCHESTRATOR_TITLE = "Task orchestrator"

/** Role children a host that drives its stages must never create: coordinators, or any child off the conversation. */
function strayRoles(api: CommandSessions): Record<string, unknown>[] {
  return api.children.filter(
    (child) =>
      child.parentID !== "parent" ||
      [TASK_ORCHESTRATOR_TITLE, REPAIR_ORCHESTRATOR_TITLE].some((title) =>
        String(child.title).startsWith(title),
      ),
  )
}

test("a host that drives its stages implements a plan with no coordinator and no task tool call", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct } = await directInstance(neutralView(api), root, HOST_DRIVEN)
  const started = await direct.startImplementation({ sessionId: "parent", plan: "1" })
  expect(started.started).toBe(true)
  await api.waitForReportContaining("completed: plan 0001-result")
  expect(api.children.length).toBeGreaterThan(0)
  expect(strayRoles(api)).toEqual([])
})

test("a host that drives its stages resumes an unloaded run with no coordinator", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const first = await directInstance(neutralView(api), root, HOST_DRIVEN)
  api.onDevelop = unloadFixtureRun
  await first.direct.startImplementation({ sessionId: "parent", plan: "1" })
  expect(await eventually(() => readAutoResumeMarker(root, RESULT_SLUG) !== undefined)).toBe(true)
  await first.dispose()
  api.onDevelop = undefined
  const stages: string[] = []
  await directInstance(neutralView(api), root, {
    ...HOST_DRIVEN,
    onTaskStage: (event) => stages.push(event.stage),
  })
  await api.waitForReportContaining("completed: plan 0001-result")
  expect(strayRoles(api)).toEqual([])
  expect(stages).toEqual(expect.arrayContaining(["setup", "develop", "teardown", "done"]))
})

test("a host that drives its stages repairs with no coordinator and reports the verified outcome", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { direct } = await directInstance(neutralView(api), root, HOST_DRIVEN)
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
  const report = await api.waitForReportContaining("independently verified")
  expect(report).toContain("Targeted plans repaired")
  expect(strayRoles(api)).toEqual([])
})
