import { expect, test } from "bun:test"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { STOP_PLAN_COMMAND_TEXT } from "@makina/core/commandText.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "a task-boundary stop names the cause and the unlanded plan state",
  async () => {
    const h = await harness("stop-reason-task", "true", {
      develop: async ({ prompt }) => {
        // A chat stop is recorded as such, never credited to the dashboard.
        await requestStop(h.root, "0001-add-math-module", "chat")
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    const report = await h.run()
    expect(report).toContain("stopped safely:")
    expect(report).toContain(`reason: stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`)
    expect(report).not.toContain("dashboard")
    expect(report).toContain("in-flight role work was interrupted")
    expect(report).not.toContain("finished before stopping")
    expect((await loadCheckpoint(h.root, "0001-add-math-module"))?.stopReason).toBe(
      `stop requested from /${STOP_PLAN_COMMAND_TEXT.name}`,
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)
