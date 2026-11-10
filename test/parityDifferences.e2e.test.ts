/**
 * Phase 6 parity suite, documented differences: behavior the two hosts intentionally do not share.
 * Each difference is asserted on both sides, so a change to either host fails here rather than
 * silently drifting. Shared outcomes live in `test/parity.e2e.test.ts`.
 */
import { describe, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { startPlanAuthor } from "../src/author.ts"
import { MODEL_COMMAND_NAME } from "../src/claude/commandCatalog.ts"
import { runHostCommand } from "../src/claude/commands.ts"
import { bindDirectWorkflows } from "../src/claude/directBinding.ts"
import { createClaudeHost } from "../src/claude/host.ts"
import { BASH_TIMEOUT, ROLE_BASH_TIMEOUT_MS, RUN_IN_BACKGROUND } from "../src/claude/roleHook.ts"
import { recordTaskStage } from "../src/claude/runBoard.ts"
import { NO_COORDINATOR_MESSAGE } from "../src/claude/settingsCommands.ts"
import { SETTINGS_ROLES } from "../src/claude/settingsPane.ts"
import { IMPLEMENT_COMMAND_NAME } from "../src/commandText.ts"
import { readFactoryConfigText } from "../src/config.ts"
import { MODEL_ROLES } from "../src/configModels.ts"
import { BASH_PROGRAM } from "../src/execution.ts"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { implementingArchitectRules } from "../src/factoryRoles.ts"
import { branchExists } from "../src/gitRepository.ts"
import { ROLE_LABELS } from "../src/modelPicker.ts"
import { noop } from "../src/noop.ts"
import { Planning } from "../src/planning.ts"
import { startMakina } from "../src/plugin.ts"
import { confinedCommand } from "../src/roleConfinement.ts"
import { notifier, REPORT_FRAME } from "../src/sessionActivity.ts"
import type { ToolCalling } from "../src/types.ts"
import { engineConfig } from "./claudeLifecycleFixtures.ts"
import { ask, CONFINEMENT, fixture, removeRoleHookFixtures } from "./claudeRoleHarness.ts"
import {
  boundSession,
  checkout,
  createRole,
  unbindHarnessRuntime,
} from "./claudeSessionApiHarness.ts"
import { TMP_VARIABLE, withStateHome } from "./env.ts"
import { removeFixtures, scratchDirectories } from "./execution.ts"
import { registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { neutralView } from "./neutralSession.ts"
import {
  CORE_COMMAND_NAMES,
  DIRECT_COMMAND_NAMES,
  MAIN_CHAT,
  OPENCODE,
  PARITY_TEST_TIMEOUT_MS,
  PLANNING_INVOCATION,
  refusalOf,
  SECOND_HOST,
} from "./parityFixtures.ts"
import { parityLifecycle } from "./parityHosts.ts"
import {
  bareImplementNotices,
  conflictRetry,
  lostRepairRole,
  ORCHESTRATOR_MODEL,
  stageDrive,
} from "./parityStages.ts"
import { mathRepository } from "./planFixture.ts"
import { PlanningApi } from "./planningApi.ts"
import { signal } from "./planningApiState.ts"
import { makinaHost } from "./pluginHooks.ts"
import { holdingAdapter } from "./pluginSessionsFixture.ts"

const { hostFor } = parityLifecycle()
const planningRoot = scratchDirectories("parity-planning-")
const stepLimitCheckout = scratchDirectories("parity-step-limit-")
registerFactoryE2eHooks()

/** Main-chat delivery: OpenCode carries the steer mode; the second host publishes a report with none. */
function deliveryDifference(): void {
  test(
    "main-chat delivery: OpenCode carries steer delivery; the second host publishes a report with none",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      await startPlanAuthor({ api: opencode.api, root: opencode.root, ...PLANNING_INVOCATION })
      expect(opencode.mainChat()[0]?.delivery).toBe("steer")

      const second = await hostFor(SECOND_HOST, true)
      await startPlanAuthor({ api: second.api, root: second.root, ...PLANNING_INVOCATION })
      const [record] = second.mainChat()
      expect(record?.kind).toBe("report")
      expect(record && "delivery" in record).toBe(false)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Final reports: OpenCode relays the framed report through the model; the second host shows its body as a summary. */
function finalReportDifference(): void {
  test(
    "a final report: OpenCode prompts the framed report; the second host publishes its body as a summary, with no prompt",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      await notifier(opencode.api, MAIN_CHAT).report("Run landed.")
      expect(opencode.mainChat().map((record) => record.text)).toEqual([
        `${REPORT_FRAME}\n\nRun landed.`,
      ])

      const second = await hostFor(SECOND_HOST, true)
      await notifier(second.api, MAIN_CHAT).report("Run landed.")
      expect(second.mainChat()).toEqual([{ text: "Run landed.", kind: "summary" }])
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Transcript and attachments: each host's own main-session read and prompt surface. */
function surfaceDifferences(): void {
  test(
    "the main session transcript: OpenCode reads it; the second host refuses because Claude Code does not expose it",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      expect(await opencode.readMainTranscript()).toHaveLength(1)

      const second = await hostFor(SECOND_HOST, true)
      expect(await refusalOf(second.readMainTranscript())).toContain(
        "the main session's transcript is not readable by Claude Code",
      )
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "prompt attachments: OpenCode forwards them; the second host refuses them",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      expect(await opencode.attachmentOutcome()).toBe("accepted")

      const second = await hostFor(SECOND_HOST, true)
      expect(await second.attachmentOutcome()).toContain(
        "Claude Code does not forward prompt attachments",
      )
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Commands: OpenCode registers the core commands; the second host runs plan, implement and repair itself. */
function commandDifferences(): void {
  test(
    "the core commands: OpenCode registers plan, approve, implement and repair",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      const { host, commands } = makinaHost(opencode.api, opencode.root)
      const unload = await withStateHome("parity-commands-", () => startMakina(host, { log: noop }))
      try {
        expect(CORE_COMMAND_NAMES.filter((name) => commands.has(name))).toEqual(CORE_COMMAND_NAMES)
      } finally {
        await unload()
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "plan, implement and repair: the second host runs each itself, and without the main chat's session id refuses it",
    async () => {
      const second = await hostFor(SECOND_HOST, true)
      const results = await Promise.all(
        DIRECT_COMMAND_NAMES.map((name) => runHostCommand({ projectDir: second.root }, name, "1")),
      )
      for (const [index, result] of results.entries()) {
        expect(result).toEqual({
          ok: false,
          reason: "command-failed",
          message: `/${DIRECT_COMMAND_NAMES[index]} needs the main chat's session id, which Claude Code did not report; nothing was started`,
        })
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** Stages: an OpenCode coordinator drives each task; the second host drives them itself. */
function stageDriveDifference(): void {
  test(
    "a task's stages: OpenCode runs a coordinator on models.orchestrator and reports no stage; the second host runs none, reports scripted setup and teardown to its cards and lands the same",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      const { host } = makinaHost(opencode.api, opencode.root)
      expect(host.onTaskStage).toBeUndefined()
      const coordinated = await stageDrive("parity-coordinated", host.drivesStages)
      expect(coordinated.outcome).toStartWith("completed:")
      expect(coordinated.stages).toEqual([])
      expect(coordinated.coordinators.length).toBeGreaterThan(0)
      expect(JSON.stringify(coordinated.coordinators[0])).toContain("orchestrator-model")
      expect(coordinated.models).toContain(`orchestrator ${ORCHESTRATOR_MODEL}`)

      const second = createClaudeHost(engineConfig("/repo")).host
      expect(second.onTaskStage).toBe(recordTaskStage)
      const driven = await stageDrive("parity-driven", second.drivesStages)
      expect(driven.outcome).toStartWith("completed:")
      expect(driven.stages).toEqual(expect.arrayContaining(["queued", "setup", "teardown", "done"]))
      expect(driven.coordinators).toEqual([])
      expect(driven.models).not.toContain("orchestrator")
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** A role's failures: only a coordinator's roles quote it, and only it judges a lost repair role. */
function roleFailureDifference(): void {
  test(
    "a role's failures: OpenCode quotes the orchestrator and spends a repair pass on a lost role; the second host does neither",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      const { host } = makinaHost(opencode.api, opencode.root)
      const quoted = await conflictRetry("parity-history-coordinated", host.drivesStages)
      expect(quoted.retry).toContain("Orchestrator instructions:\nResolve conflicts in bun.lock\n")
      const judged = await lostRepairRole(opencode.root, host.drivesStages)
      expect(judged).toMatchObject({ stage: "failed", done: true })

      const second = createClaudeHost(engineConfig("/repo")).host
      const driven = await conflictRetry("parity-history-driven", second.drivesStages)
      expect(driven.retry).toContain("## Failure 1 (develop)\nWorker report and diagnosis:")
      expect(driven.retry).not.toContain("Orchestrator instructions")
      const restarted = await lostRepairRole(opencode.root, second.drivesStages)
      expect(restarted).toMatchObject({ stage: "architect", done: false })
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** The task tool: OpenCode's coordinator calls it; the second host has no caller, so no tool. */
function taskToolDifference(): void {
  test(
    "the task tool and its architect consultation: OpenCode offers them to a coordinator; the second host serves no such tool",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      const { host, tools } = makinaHost(opencode.api, opencode.root)
      const parts = createClaudeHost(
        engineConfig((await hostFor(SECOND_HOST, true)).root, MAIN_CHAT),
      )
      const unloads = await withStateHome("parity-task-tool-", () =>
        Promise.all([startMakina(host, { log: noop }), startMakina(parts.host, { log: noop })]),
      )
      try {
        expect(tools.get("task")?.description).toContain(
          "action=architect requests a task consultation",
        )
        expect(parts.tools().map((tool) => tool.name)).not.toContain("task")
      } finally {
        await Promise.all(unloads.map((unload) => unload()))
      }
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** The orchestrator role: a model setting on OpenCode, and a one-line refusal on the second host. */
function orchestratorModelDifference(): void {
  test(
    "the orchestrator model: OpenCode's pickers take the role; the second host refuses it in one line and writes nothing",
    async () => {
      expect(MODEL_ROLES).toContain("orchestrator")
      expect(ROLE_LABELS.orchestrator).toBeDefined()

      const second = await hostFor(SECOND_HOST, true)
      const settings = await readFactoryConfigText(second.root)
      const refused = await runHostCommand(
        { projectDir: second.root },
        MODEL_COMMAND_NAME,
        "orchestrator sonnet#high",
      )
      expect(refused.ok === false && refused.message).toContain(NO_COORDINATOR_MESSAGE)
      expect(SETTINGS_ROLES).not.toContain("orchestrator" as never)
      expect(await readFactoryConfigText(second.root)).toBe(settings)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** A bare implement: OpenCode starts auto mode itself; the second host starts it through its direct workflow. */
function bareImplementDifference(): void {
  test(
    "a bare implement: OpenCode starts auto mode itself and answers a notice; the second host starts auto mode through its direct workflow and answers one line",
    async () => {
      const opencode = await hostFor(OPENCODE, true)
      // Invalid factory settings keep the run from starting, so the mode starts without a model turn.
      await writeFile(join(opencode.root, ".makina/factory.toml"), "base_branch = = 2\n")
      const notices = await bareImplementNotices(opencode.api, opencode.root)
      expect(JSON.stringify(notices)).toContain("Makina auto mode started")
      expect(opencode.mainChat()).toEqual([])

      const second = await hostFor(SECOND_HOST, true)
      const starts: unknown[] = []
      const unbind = bindDirectWorkflows({
        startPlanning: () => Promise.reject(new Error("no planning in this test")),
        startRepair: () => Promise.reject(new Error("no repair in this test")),
        startImplementation: (start) => {
          starts.push(start)
          return Promise.resolve({ content: "started", started: true as const })
        },
        startAutoImplementation: (start) => {
          starts.push(start)
          return Promise.resolve({ content: "auto mode started", started: true as const })
        },
        planningStatus: () => undefined,
      })
      try {
        const result = await runHostCommand(
          { projectDir: second.root, sessionId: MAIN_CHAT },
          IMPLEMENT_COMMAND_NAME,
          "",
        )
        expect(result).toEqual({ ok: true, text: "auto mode started" })
      } finally {
        unbind()
      }
      expect(starts).toEqual([{ sessionId: MAIN_CHAT, root: second.root }])
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** One repository planned by one host's planning surface, its planner disposed and its checkout removed. */
async function withPlanner(
  toolCalling: ToolCalling,
  run: (root: string, api: PlanningApi, planner: Planning) => Promise<void>,
): Promise<void> {
  const root = await planningRoot()
  await mathRepository(
    root,
    `base_branch = "main"\nconcurrency = 1\n[models]\narchitect = "test/architect#high"\nreviewer = "test/reviewer#medium"\n[caps]\nplan_critic_iterations = 1\n`,
  )
  const api = new PlanningApi(root)
  const planner = new Planning(neutralView(api), () => Promise.resolve(true), noop, { toolCalling })
  api.planner = planner
  api.controls.add("failReview")
  try {
    await run(root, api, planner)
  } finally {
    await planner.dispose()
    await removeFixtures([root])
  }
}

/** A failed batch: both hosts keep it; only the second host's direct planning reports what remains and tells a retry it covers no goal. */
function failedBatchDifference(): void {
  const objective = "Build math"
  const slug = "math-tools"
  const plans = [{ slug: "math-core", objective: "Provide addition", dependsOn: [] }]
  const noGoal = "have no reviewed head"
  test(
    "a batch that fails review: both hosts keep it; the OpenCode tool states its cause alone; second-host direct planning names what remains, and its retry is told the batch covers no goal",
    () =>
      withStateHome("parity-failed-batch-", async () => {
        await withPlanner("code-mode", async (root, api, planner) => {
          const session = crypto.randomUUID()
          await planner.execute(session, { action: "discover", objective }, signal())
          await expect(
            planner.execute(session, { action: "author", slug, plans }, signal()),
          ).rejects.toThrow("plan review budget exhausted")
          expect(await branchExists(root, `plans/${slug}`)).toBe(true)
          await planner.execute(crypto.randomUUID(), { action: "discover", objective }, signal())
          expect(api.prompts.some((text) => text.includes(noGoal))).toBe(false)
          expect(api.prompts.some((text) => text.includes("To discard it:"))).toBe(false)
        })
        await withPlanner("direct", async (root, api, planner) => {
          const direct = async (): Promise<void> => {
            api.discoveryReplies.push(JSON.stringify({ slug, plans, decisions: [] }))
            await planner.planDirectly({
              sessionId: crypto.randomUUID(),
              objective,
              ask: () => Promise.resolve(undefined),
              signal: signal(),
              onPhase: noop,
            })
          }
          await direct()
          expect(await branchExists(root, `plans/${slug}`)).toBe(true)
          expect(api.prompts.some((text) => text.includes("To discard it:"))).toBe(true)
          await direct()
          expect(api.prompts.some((text) => text.includes(noGoal))).toBe(true)
        })
      }),
    PARITY_TEST_TIMEOUT_MS,
  )
}

/** A role's shell: OpenCode's keeps its session's environment; the second host's gets the role's recorded one. */
function shellEnvironmentDifference(): void {
  test("a role shell: OpenCode's inherits its environment; the second host's runs in the foreground with the role's recorded one", async () => {
    expect(confinedCommand("env", BASH_PROGRAM, CONFINEMENT)).not.toContain("--args")
    try {
      const f = await fixture(implementingArchitectRules())
      const verdict = await ask(f, "Bash", { command: "env" })
      expect(String(verdict.input?.command)).toContain("--args")
      expect(verdict.input).toMatchObject({
        [BASH_TIMEOUT]: ROLE_BASH_TIMEOUT_MS,
        [RUN_IN_BACKGROUND]: false,
      })
    } finally {
      await removeRoleHookFixtures()
    }
  })
}

/** A role's step limit: OpenCode counts each model step; the second host has no per-step hook and keeps only the wall-clock limit. */
function stepLimitDifference(): void {
  test("a developer's step limit: OpenCode fails the step past it; the second host accepts the spawn and runs the turn", async () => {
    const directory = await checkout(stepLimitCheckout)
    const opencode = await holdingAdapter()
    try {
      await opencode.adapter.api.environment?.({
        [SESSION_ID_FIELD]: "developer",
        variables: {},
        checkout: directory,
        stepLimit: 1,
      })
      opencode.step("developer")
      expect(() => opencode.step("developer")).toThrow(
        "role turn spent its 1 model steps without reporting",
      )
    } finally {
      await opencode.adapter.dispose()
    }

    const second = await boundSession(stepLimitCheckout)
    try {
      const sessionId = await createRole(second.api, second.directory)
      await second.api.environment?.({
        [SESSION_ID_FIELD]: sessionId,
        variables: { [TMP_VARIABLE]: join(second.directory, "tmp") },
        checkout: second.directory,
        stepLimit: 1,
      })
      await second.api.prompt({ [SESSION_ID_FIELD]: sessionId, text: "go", id: "msg_1" })
      expect(second.h.processes[0]?.sent).toEqual([{ admissionId: "msg_1", text: "go" }])
    } finally {
      unbindHarnessRuntime()
    }
  })
}

/** A role's turn: OpenCode prompts its native child session; the second host runs a background agent. */
function roleAgentDifference(): void {
  test(
    "a role's turn: OpenCode prompts its child session; the second host starts one background agent",
    async () => {
      expect(await (await hostFor(OPENCODE, true)).agentsOfRoleTurn()).toBe(0)
      expect(await (await hostFor(SECOND_HOST, true)).agentsOfRoleTurn()).toBe(1)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}

describe("documented differences between the two hosts", () => {
  deliveryDifference()
  finalReportDifference()
  surfaceDifferences()
  commandDifferences()
  stageDriveDifference()
  roleFailureDifference()
  taskToolDifference()
  orchestratorModelDifference()
  bareImplementDifference()
  failedBatchDifference()
  shellEnvironmentDifference()
  stepLimitDifference()
  roleAgentDifference()
})
