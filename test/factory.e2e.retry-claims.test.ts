import { expect, test } from "bun:test"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { requestStop } from "../src/checkpointStop.ts"
import { pathPresent } from "../src/fsPath.ts"
import { STOP_POLL_INTERVAL_MS } from "../src/runControl.ts"
import { sh } from "./execution.ts"
import { dependencyHarness } from "./factoryE2eDependencyHelpers.ts"
import {
  CANCELLATION_POLL_INTERVAL_MS,
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_ALL,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
  sleep,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

/** The packet heading of the fixture plan's second task, which depends on the first. */
const DEPENDENT_TASK_HEADING = "# Task 0102-add-negate-function"

registerFactoryE2eHooks()

test("retrying a failed task whose branch packet is already in progress claims it without an empty commit", async () => {
  const state = { broken: true }
  const isBroken = (): boolean => state.broken
  const h = await harness(
    "retry-claimed-packet",
    "true",
    {
      develop: ({ prompt }) => {
        if (isBroken()) {
          throw new Error("model unavailable")
        }
        return devWork(prompt)
      },
      takeover: ({ prompt }) => {
        if (isBroken()) {
          throw new Error("architect model unavailable")
        }
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  expect(await h.run()).toStartWith("failed:")
  const failedTask = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
    "add-math-functions"
  ]
  expect(failedTask?.stage).toBe("failed")
  const worktree = failedTask?.worktree ?? ""
  // Simulate failTask's swallowed status write: the branch packet still says in_progress.
  const marked = await sh(
    worktree,
    `files=$(git grep -l '^status: failed' -- ${PLAN_RECORD_PATH}) && sed -i 's/^status: failed$/status: in_progress/' $files && git commit -qam 'test: lose the failure record'`,
  )
  expect(marked.code).toBe(0)
  state.broken = false
  expect(await h.run()).toStartWith("completed:")
})

test("safe stops preserve landed tasks and resume the remaining work", async () => {
  const control = { stopsLeft: 1, root: "" }
  const h = await harness("stop-resume", "true", {
    develop: async ({ prompt }) => {
      const reply = await devWork(prompt)
      // The stop comes during the dependent task, once the first has landed, after its work is
      // written, as an interrupted role writes nothing more; the developer then stays until the
      // stop poll has surely seen it, so the dependent task is interrupted.
      if (control.stopsLeft > 0 && prompt.includes(DEPENDENT_TASK_HEADING)) {
        control.stopsLeft -= 1
        await requestStop(control.root, "0001-add-math-module", "dashboard")
        await Bun.sleep(2 * STOP_POLL_INTERVAL_MS)
      }
      return reply
    },
    review: ACCEPT,
    integration: ACCEPT,
  })
  control.root = h.root
  expect(await h.run()).toStartWith("stopped safely:")
  expect(await h.run()).toStartWith("completed:")
  const developed = h.api.prompts.filter((prompt) =>
    prompt.startsWith("You are the factory developer"),
  )
  // The landed task is never developed again; the interrupted one is developed once more.
  expect(developed.filter((prompt) => prompt.includes(DEPENDENT_TASK_HEADING))).toHaveLength(2)
  expect(developed.filter((prompt) => !prompt.includes(DEPENDENT_TASK_HEADING))).toHaveLength(1)
})

test("idle workers remain available when a dependency unlocks parallel tasks", async () => {
  const h = await harness(
    "fanout",
    "true",
    {
      develop: async ({ prompt }) => {
        await sleep(CANCELLATION_POLL_INTERVAL_MS)
        return devWork(prompt)
      },
      review: ACCEPT,
      integration: ACCEPT,
    },
    { fanout: true, configText: MODELS_ALL.replace("concurrency = 1", "concurrency = 2") },
  )
  expect(await h.run()).toStartWith("completed:")
  expect(h.api.maxConcurrentTaskActors).toBeGreaterThanOrEqual(2)
  expect((await sh(h.root, "bun run checks/verify-other.ts")).code).toBe(0)
})

test("integration fixer failures clean up the session and persist a failed phase", async () => {
  const h = await harness(
    "integration-fixer-error",
    "true",
    {
      develop: DEVELOP,
      review: ACCEPT,
      integration: () => verdictReply("REJECT"),
      integrationFix: () => {
        throw new Error("fixer unavailable")
      },
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  await expect(h.run()).rejects.toThrow("fixer unavailable")
  expect(h.api.interrupted).toHaveLength(h.api.created.length)
  const state = await Bun.file(
    join(h.root, ".makina/factory/0001-add-math-module/state.json"),
  ).json()
  expect(state.phase).toBe("failed")
  expect(await pathPresent(join(h.root, ".makina/factory/0001-add-math-module/run.lock"))).toBe(
    false,
  )
})

test(
  "a plan without depended-on plans is unaffected",
  async () => {
    const h = await dependencyHarness("independent", undefined)
    const report = await h.run()
    expect(report).toStartWith("completed:")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
