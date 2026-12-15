/** The parity suite's drives over the shared factory fixtures: a task's stages on each host, and a bare implement. */
import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createClaudeHost } from "@makina/claude/host.ts"
import { createClaudeSessionApi } from "@makina/claude/sessionApi.ts"
import type { FakeMod, FakeRoleAgent } from "@makina/claude/test/claudeFakeMod.ts"
import { engineConfig } from "@makina/claude/test/claudeLifecycleFixtures.ts"
import { agentHarness } from "@makina/claude/test/claudeRoleAgentHarness.ts"
import {
  FACTORY_INVOCATION,
  MAIN_CHAT,
  MAIN_EFFORT,
  MAIN_MODEL,
  OPENCODE,
  PARITY_TEST_TIMEOUT_MS,
  PLAN_RECORD,
  PLAN_SLUG,
} from "@makina/claude/test/parityFixtures.ts"
import { integrationWorktreePath } from "@makina/core/checkpoint.ts"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import {
  INVOKING_SESSION_ID_KEY,
  PARENT_ID_KEY,
  SESSION_ID_FIELD,
} from "@makina/core/externalKeys.ts"
import { runFactory } from "@makina/core/factory.ts"
import type { HostLoad } from "@makina/core/hostLoad.ts"
import { noop } from "@makina/core/noop.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { startMakina } from "@makina/core/plugin.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import type { ToolCalling } from "@makina/core/types.ts"
import { FakeApi } from "@makina/opencode/test/factoryE2eFakeApi.ts"
import { REVIEW_ID_PATTERN } from "@makina/opencode/test/factoryE2eFixtures.ts"
import { buildRepo, harness } from "@makina/opencode/test/factoryE2eHarness.ts"
import {
  ACCEPT,
  DEVELOP,
  devWork,
  finalVerdictReply,
  verdictReply,
} from "@makina/opencode/test/factoryE2eScripts.ts"
import { neutralView } from "@makina/opencode/test/neutralSession.ts"
import { makinaHost } from "@makina/opencode/test/pluginHooks.ts"

/** The title a task's coordinator session carried while a model drove a task's stages. */
const COORDINATOR_TITLE = "Task orchestrator"

/** The chat the factory fixture runs from, which every role session is parented on. */
const INVOKING_CHAT = "fake-parent"

/** The project file the correction scenario's plan-tier gate requires on the combined tree. */
const CORRECTED_FILE = "COMBINED"

/** The stages every task reports whatever its roles do: its queue, scripted setup and teardown, and its end. */
const SCRIPTED_STAGES = ["queued", "setup", "teardown", "done"]

const CLAUDE_ROLE_POLL_MS = 10
const AGENT_RETRY_BACKOFF_MS = 1
const OPENCODE_PARENT_CHAT = "fake-parent"
const IDLE_MACHINE: HostLoad = {
  load1: 0.1,
  load5: 0.1,
  cpuCount: 8,
  memoryAvailable: 0.9,
  swapUsed: 0,
}
const claudeStageStateScratch = scratchDirectories("parity-claude-stages-")

/** Produce the scripted role reply matching a spawned Claude agent turn prompt. */
async function scriptedReply(description: string, prompt: string): Promise<string> {
  if (description.startsWith("Developer:")) {
    return completeReport(await devWork(prompt))
  }
  if (prompt.startsWith("You are the final integration reviewer")) {
    return finalVerdictReply(prompt)
  }
  const reviewId = REVIEW_ID_PATTERN.exec(prompt)?.groups?.id
  return verdictReply("ACCEPT", [], undefined, reviewId)
}

/** Poll spawned FakeMod agents and end each running turn with its scripted role response. */
function driveClaudeRoles(mod: FakeMod): () => Promise<void> {
  const handled = new Map<string, number>()
  const inFlight = new Set<string>()
  let stopped = false
  let active: Promise<void> = Promise.resolve()

  const answerAgent = async (agent: FakeRoleAgent): Promise<void> => {
    const prompt = agent.prompts.at(-1)
    if (prompt === undefined) {
      return
    }
    const text = await scriptedReply(agent.description, prompt)
    if (!stopped && agent.status === "running") {
      mod.endTurn(agent.id, { text })
    }
  }

  const timer = setInterval(() => {
    if (stopped) {
      return
    }
    const pending = mod.agents.filter(
      (agent) =>
        agent.status === "running" &&
        agent.admissionId !== undefined &&
        !inFlight.has(agent.id) &&
        (handled.get(agent.id) ?? 0) < agent.prompts.length,
    )
    if (pending.length === 0) {
      return
    }
    for (const agent of pending) {
      handled.set(agent.id, agent.prompts.length)
      inFlight.add(agent.id)
    }
    const batch = Promise.all(
      pending.map((agent) => answerAgent(agent).finally(() => inFlight.delete(agent.id))),
    ).then(noop)
    active = active.then(() => batch)
  }, CLAUDE_ROLE_POLL_MS)

  return async () => {
    stopped = true
    clearInterval(timer)
    await active
  }
}

/** Drive a single-task plan through the named host's real session API and return its landing outcome. */
async function runHostStageDrive(
  hostName: string,
): Promise<{ result: string; stages: string[]; root: string }> {
  const root = await buildRepo(`parity-real-stages-${hostName}`, "true", { single: true })
  const config = parseFactoryConfig(await Bun.file(join(root, ".makina", "factory.toml")).text())
  config.agentRetryBackoffMs = AGENT_RETRY_BACKOFF_MS
  const plan = await loadPlan(join(root, PLAN_RECORD))
  plan.relPath = PLAN_RECORD
  const stages: string[] = []
  let invokingSessionId = MAIN_CHAT
  let api: SessionApi
  let cleanup = (): Promise<void> => Promise.resolve()
  if (hostName === OPENCODE) {
    invokingSessionId = OPENCODE_PARENT_CHAT
    api = neutralView(new FakeApi({ develop: DEVELOP, review: ACCEPT }))
  } else {
    const h = await agentHarness(claudeStageStateScratch, {
      facts: { model: MAIN_MODEL, effort: MAIN_EFFORT },
    })
    const engine = createClaudeSessionApi({ sessionId: MAIN_CHAT, projectDir: root })
    const stopRoles = driveClaudeRoles(h.mod)
    ;({ api } = engine)
    cleanup = () =>
      Promise.all([stopRoles(), engine.dispose()]).then(() => {
        h.agents.close()
        h.unbind()
      })
  }
  try {
    const result = await runFactory({
      api,
      root,
      plan,
      config,
      [INVOKING_SESSION_ID_KEY]: invokingSessionId,
      toolCalling: toolCallingOf(hostName),
      log: noop,
      loadSample: () => IDLE_MACHINE,
      onTaskStage: (event) => {
        if (!("agent" in event)) {
          stages.push(event.stage)
        }
      },
    })
    return { result, stages, root }
  } finally {
    await cleanup()
  }
}

/** How a host calls the core tools, which its role packets spell. */
function toolCallingOf(hostName: string): ToolCalling {
  if (hostName === OPENCODE) {
    return FACTORY_INVOCATION.toolCalling
  }
  return createClaudeHost(engineConfig("/repo")).host.toolCalling ?? FACTORY_INVOCATION.toolCalling
}

/** Run a single-task plan through the host's real session API instead of the OpenCode harness. */
function realSessionStageScenario(hostName: string): void {
  test(
    "each host drives a single-task plan through its real session API and lands on main",
    async () => {
      const { result, stages, root } = await runHostStageDrive(hostName)
      expect(result).toStartWith("completed:")
      expect(stages).toEqual(expect.arrayContaining(SCRIPTED_STAGES))
      expect(await Bun.file(join(root, "src", "mathmod.ts")).exists()).toBe(true)
    },
    PARITY_TEST_TIMEOUT_MS,
  )
}
/** Both hosts drive a task's stages themselves: no coordinator session, the same stages, the same landing. */
function stageScenarios(hostName: string): void {
  test(
    "a task's stages are driven by the host itself, with no coordinator session, and the plan lands",
    async () => {
      const stages: string[] = []
      const h = await harness(
        `parity-stages-${hostName}`,
        "true",
        { develop: DEVELOP, review: ACCEPT },
        {
          toolCalling: toolCallingOf(hostName),
          onTaskStage: (event) => {
            if (!("agent" in event)) {
              stages.push(event.stage)
            }
          },
        },
      )
      expect(await h.run()).toStartWith("completed:")
      expect(stages).toEqual(expect.arrayContaining(SCRIPTED_STAGES))
      const titles = h.api.created.map((entry) => String(entry.title))
      expect(titles.filter((title) => title.startsWith(COORDINATOR_TITLE))).toEqual([])
      expect(titles.some((title) => title.startsWith("Developer: 0101"))).toBe(true)
      expect(h.api.created.every((entry) => entry[PARENT_ID_KEY] === INVOKING_CHAT)).toBe(true)
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  test(
    "a failed final plan gate is corrected in the run by an architect, a fresh reviewer accepts the correction, and the plan lands",
    async () => {
      const h = await harness(
        `parity-correction-${hostName}`,
        "true",
        {
          develop: DEVELOP,
          review: ACCEPT,
          integrationFix: async () => {
            await writeFile(
              join(integrationWorktreePath(h.root, PLAN_SLUG), CORRECTED_FILE),
              "corrected\n",
            )
            return "Added the file the gate requires."
          },
          integration: ACCEPT,
        },
        { toolCalling: toolCallingOf(hostName) },
      )
      h.config.gates.push({ name: "combined", command: `test -s ${CORRECTED_FILE}` })
      h.config.planGateSeconds = 0
      expect(await h.run(), h.logs.join("\n")).toStartWith("completed:")
      const titles = h.api.created.map((entry) => String(entry.title))
      expect(titles).toContainEqual(expect.stringContaining("Architect: plan gate correction"))
      expect(titles).toContainEqual(expect.stringContaining("Reviewer: plan gate correction"))
      expect(h.api.created.every((entry) => entry[PARENT_ID_KEY] === INVOKING_CHAT)).toBe(true)
    },
    PARITY_TEST_TIMEOUT_MS,
  )

  realSessionStageScenario(hostName)
}

/** The notices a bare implement command leaves on OpenCode, which runs no direct workflow. */
async function bareImplementNotices(api: SessionApi, root: string): Promise<unknown[]> {
  const notices: unknown[] = []
  const noticing = {
    ...api,
    synthetic: (input: Parameters<NonNullable<typeof api.synthetic>>[0]) => {
      notices.push(input)
      return api.synthetic?.(input) ?? Promise.resolve()
    },
  }
  const { host, commands } = makinaHost(noticing, root)
  const unload = await withStateHome("parity-bare-implement-", () =>
    startMakina(host, { log: noop }),
  )
  try {
    await commands.get(IMPLEMENT_COMMAND_NAME)?.execute({
      [SESSION_ID_FIELD]: MAIN_CHAT,
      prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
      delivery: "steer",
    } as never)
  } finally {
    await unload()
  }
  return notices
}

export { bareImplementNotices, stageScenarios }
