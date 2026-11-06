/** A developer's report on a host that drives its stages: a FAILED report ends its part in the task. */
import { expect, test } from "bun:test"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { failedReport } from "./developerReport.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, devWork } from "./factoryE2eScripts.ts"
import { shellFreeWork } from "./factoryE2eTaskHelpers.ts"

registerFactoryE2eHooks()

const FIRST_TASK_FILE = "0101-add-math-functions"

test(
  "a developer's FAILED report reaches the architect with no developer retry",
  async () => {
    let developers = 0
    const h = await harness(
      "host-stages-escalation",
      "true",
      {
        develop: ({ task, prompt }) => {
          if (task !== FIRST_TASK_FILE) {
            return devWork(prompt)
          }
          developers += 1
          return failedReport("API rejects nulls", ["Used the API"], ["proof: exit 1"])
        },
        takeover: ({ prompt }) => {
          expect(prompt).toContain("API rejects nulls")
          return shellFreeWork(prompt)
        },
        review: ACCEPT,
        integration: ACCEPT,
      },
      { drivesStages: true },
    )
    expect(await h.run()).toStartWith("completed:")
    expect(developers).toBe(1)
    const state = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
      "add-math-functions"
    ]
    expect(state?.architectTakenOver).toBe(true)
    expect(state?.developerFailureCount).toBeUndefined()
  },
  FACTORY_TEST_TIMEOUT_MS,
)
