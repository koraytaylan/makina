/** The parity suite's drives over the shared factory fixtures: a task's stages on each host, and a bare implement. */
import { expect, test } from "bun:test"
import { createClaudeHost } from "../src/claude/host.ts"
import { IMPLEMENT_COMMAND_NAME } from "../src/commandText.ts"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { noop } from "../src/noop.ts"
import { startMakina } from "../src/plugin.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { ToolCalling } from "../src/types.ts"
import { engineConfig } from "./claudeLifecycleFixtures.ts"
import { withStateHome } from "./env.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"
import {
  FACTORY_INVOCATION,
  MAIN_CHAT,
  OPENCODE,
  PARITY_TEST_TIMEOUT_MS,
} from "./parityFixtures.ts"
import { makinaHost } from "./pluginHooks.ts"

/** The title a task's coordinator session carried while a model drove a task's stages. */
const COORDINATOR_TITLE = "Task orchestrator"

/** The chat the factory fixture runs from, which every role session is parented on. */
const INVOKING_CHAT = "fake-parent"

/** The stages every task reports whatever its roles do: its queue, scripted setup and teardown, and its end. */
const SCRIPTED_STAGES = ["queued", "setup", "teardown", "done"]

/** How a host calls the core tools, which its role packets spell. */
function toolCallingOf(hostName: string): ToolCalling {
  if (hostName === OPENCODE) {
    return FACTORY_INVOCATION.toolCalling
  }
  return createClaudeHost(engineConfig("/repo")).host.toolCalling ?? FACTORY_INVOCATION.toolCalling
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
        { toolCalling: toolCallingOf(hostName), onTaskStage: (event) => stages.push(event.stage) },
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
