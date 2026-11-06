import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { gitOk } from "../src/git.ts"
import { loadPlan } from "../src/plan.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "../src/taskRetry.ts"
import { INTEGRATION_WORKTREE_PATH, PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import {
  DEFAULT_DEVELOPER_ATTEMPTS,
  MODELS_ALL,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a landing commit whose tree differs from the verified head is never recorded as landed", async () => {
  const h = await harness("drifted-landing-tree", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  // Whatever rewrites it, a sealed landing commit that drifted from the verified tree fails closed.
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    const output = await original(cwd, args, options)
    if (cwd === h.root && args.some((arg) => arg.startsWith("chore: land plan "))) {
      await writeFile(join(h.root, "drift.txt"), "unverified\n")
      await original(cwd, ["add", "--", "drift.txt"])
      await original(cwd, ["commit", "--amend", "--no-edit", "--quiet"])
    }
    return output
  })
  let outcome: string
  try {
    outcome = await h.run().catch((error: unknown) => errorMessage(error))
  } finally {
    stub.mockRestore()
  }
  expect(outcome).toContain("does not hold the verified tree")
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).not.toBe("landed")
})

test("a failed landed-checkout cleanup cannot split the landing record from the checkpoint", async () => {
  const h = await harness("landing-cleanup-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const taskCheckouts = join(h.root, `.makina/factory/${PLAN_SLUG}/wt/`)
  let refused = 0
  const stub = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
    const [command, action, force, path] = args
    if (
      cwd === h.root &&
      `${command} ${action} ${force}` === "worktree remove --force" &&
      path?.startsWith(taskCheckouts) &&
      path !== integration &&
      refused === 0
    ) {
      refused += 1
      return Promise.reject(new Error("simulated worktree removal failure"))
    }
    return original(cwd, args, options)
  })
  let report: string
  try {
    report = await h.run()
  } finally {
    stub.mockRestore()
  }
  expect(refused).toBe(1)
  expect(report).toStartWith("completed:")
  expect(
    h.logs.some((line) =>
      line.includes("landed checkout removal failed: simulated worktree removal failure"),
    ),
  ).toBe(true)
  // The still-registered checkout keeps its branch, and that failure is named too.
  expect(h.logs.some((line) => line.includes("landed branch deletion failed:"))).toBe(true)
  const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
  expect(tasks.every((task) => task.stage === "done" && task.landingOid !== undefined)).toBe(true)
  const plan = await loadPlan(join(h.root, PLAN_RECORD_PATH))
  expect(plan.tasks.every((task) => task.status === "done" && task.mergedAs !== "")).toBe(true)
})

test("plan landing persists the landed phase before its logged best-effort cleanup", async () => {
  const h = await harness("plan-landing-cleanup-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const gitModule = await import("../src/git.ts")
  const original = gitModule.gitOk
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const phases: Array<string | undefined> = []
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    if (cwd === h.root && args.join(" ") === `worktree remove --force ${integration}`) {
      phases.push((await loadCheckpoint(h.root, PLAN_SLUG))?.phase)
      throw new Error("simulated integration checkout removal failure")
    }
    return original(cwd, args, options)
  })
  let report: string
  try {
    report = await h.run()
  } finally {
    stub.mockRestore()
  }
  expect(report).toStartWith("completed:")
  // The cleanup ran only after the landed phase was durable.
  expect(phases).toEqual(["landed"])
  expect(h.logs).toContainEqual(
    `Factory ${PLAN_SLUG}: integration checkout removal failed: simulated integration checkout removal failure`,
  )
  // The plan branch is still checked out in the kept checkout, so its deletion fails visibly too.
  expect(h.logs).toContainEqual(
    expect.stringContaining(`Factory ${PLAN_SLUG}: plan branch deletion failed:`),
  )
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
  expect(await gitOk(h.root, ["log", "-1", "--format=%s"])).toStartWith("chore: land plan")
})

test("a task verdict recovered by the verdict retry is still reported in the main chat", async () => {
  let malformed = false
  const h = await harness("verdict-retry-milestone", "true", {
    develop: DEVELOP,
    review: () => {
      if (malformed) {
        return verdictReply("ACCEPT")
      }
      malformed = true
      return "Looks fine to me."
    },
    integration: ACCEPT,
  })
  // Task-scoped milestones address the coordinator, whose inbox the role API keeps quiet.
  const activityModule = await import("../src/sessionActivity.ts")
  const original = activityModule.roleMilestone
  const milestones: string[] = []
  const spy = spyOn(activityModule, "roleMilestone").mockImplementation(
    (api, parentId, text, metadata) => {
      milestones.push(text)
      return original(api, parentId, text, metadata)
    },
  )
  try {
    expect(await h.run()).toStartWith("completed:")
  } finally {
    spy.mockRestore()
  }
  expect(malformed).toBe(true)
  expect(milestones).toContain("Task add-math-functions: ACCEPT (0 findings).")
  expect(milestones).toContain("Task add-negate-function: ACCEPT (0 findings).")
})

test("an integration verdict recovered by the verdict retry is still reported in the main chat", async () => {
  let malformed = false
  const h = await harness("integration-verdict-retry-milestone", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: () => {
      if (malformed) {
        return verdictReply("ACCEPT")
      }
      malformed = true
      return "The integration looks fine to me."
    },
  })
  const activityModule = await import("../src/sessionActivity.ts")
  const original = activityModule.roleMilestone
  const milestones: string[] = []
  const spy = spyOn(activityModule, "roleMilestone").mockImplementation(
    (api, parentId, text, metadata) => {
      milestones.push(text)
      return original(api, parentId, text, metadata)
    },
  )
  try {
    expect(await h.run()).toStartWith("completed:")
  } finally {
    spy.mockRestore()
  }
  expect(malformed).toBe(true)
  expect(milestones).toContain("Integration round 1: ACCEPT (0 findings).")
})

test("failed sessions are stopped and retained while retry budgets reset and the architect keeps the task", async () => {
  const state = { broken: true }
  const isBroken = (): boolean => state.broken
  const h = await harness(
    "developer-error",
    "true",
    {
      develop: ({ prompt }) => {
        if (isBroken()) {
          throw new Error("model unavailable")
        }
        if (prompt.includes("# Task 0101-add-math-functions")) {
          expect(prompt).toContain("model unavailable")
          expect(prompt).toContain("architect model unavailable")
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
  expect(h.api.interrupted).toHaveLength(h.api.created.length)
  state.broken = false
  expect(await h.run()).toStartWith("completed:")
  expect(h.api.interrupted).toHaveLength(h.api.created.length)
  const taskCheckpoint = (await loadCheckpoint(h.root, "0001-add-math-module"))?.tasks[
    "add-math-functions"
  ]
  expect(taskCheckpoint?.developerFailureCount).toBe(0)
  expect(taskCheckpoint?.developerFailures).toHaveLength(
    DEFAULT_DEVELOPER_ATTEMPTS + 1 + MAX_TAKEOVER_CORRECTIONS,
  )
  expect(taskCheckpoint?.architectTakenOver).toBe(true)
  expect(taskCheckpoint?.architectCorrections).toBe(0)
})
