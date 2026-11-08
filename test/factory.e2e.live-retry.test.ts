import { expect, test } from "bun:test"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { type LiveTaskRetryOutcome, retryLiveTask } from "../src/liveTaskRetry.ts"
import { failedReport } from "./developerReport.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

const FAILING = "add-math-functions"
const RUNNING = "add-negate-function"

/** Each way a task is driven: by a coordinator (OpenCode) or by the host's own stages (Claude Code). */
const DRIVES = [
  { host: "a coordinator", drivesStages: undefined },
  { host: "the host's own stages", drivesStages: true as const },
]

const failed = (): string => failedReport("A structural blocker", ["Tried"], ["It fails"])

test.each(DRIVES)(
  "under $host a task that failed is retried in its live run with a fresh budget and lands",
  async ({ drivesStages }) => {
    const outcomes: LiveTaskRetryOutcome[] = []
    let takeovers = 0
    const retry = (id: string) => retryLiveTask(h.root, PLAN_SLUG, id)
    const h = await harness(
      `live-retry-${drivesStages ?? false}`,
      "true",
      {
        develop: async ({ prompt }) => {
          if (prompt.includes("# Task 0101-")) {
            return failed()
          }
          // The one worker runs this task after the first one failed, so the run is still live.
          outcomes.push(await retry(RUNNING), await retry("no-such-task"))
          outcomes.push(await retry(FAILING), await retry(FAILING))
          return devWork(prompt)
        },
        takeover: ({ prompt }) => {
          if (!prompt.includes("# Task 0101-")) {
            return devWork(prompt)
          }
          takeovers += 1
          if (takeovers === 1) {
            return failed()
          }
          return devWork(prompt)
        },
        review: ACCEPT,
        integration: ACCEPT,
      },
      { independent: true, drivesStages },
    )
    expect(await h.run()).toStartWith("completed:")
    // A running task has not failed, an unknown one is named, and a queued retry is not repeated.
    expect(outcomes).toEqual(["not-failed", "unknown-task", "retried", "not-failed"])
    expect(takeovers).toBe(2)
    expect(h.logs).toContainEqual(expect.stringContaining(`task ${FAILING}: retry requested`))
    expect(h.logs).toContainEqual(expect.stringContaining("retrying with a fresh budget"))
    expect((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[FAILING]?.stage).toBe("done")
    // Once the run ended, nothing registers a retry for it.
    expect(await retry(FAILING)).toBe("not-live")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
