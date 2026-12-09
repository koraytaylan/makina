import { expect, spyOn, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { MAX_TAKEOVER_CORRECTIONS } from "@makina/core/taskRetry.ts"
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
  })
  const gitModule = await import("@makina/core/git.ts")
  const original = gitModule.gitOk
  // Whatever rewrites it, a sealed landing commit that drifted from the verified tree fails closed.
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    const output = await original(cwd, args, options)
    if (cwd.endsWith("/landing") && args.some((arg) => arg.startsWith("chore: land plan "))) {
      await writeFile(join(cwd, "drift.txt"), "unverified\n")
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
  const checkpoint = await loadCheckpoint(h.root, PLAN_SLUG)
  expect(checkpoint?.phase).not.toBe("landed")
  // The drifted commit was built apart from the person's checkout, which never moved.
  expect(await revParse(h.root, "HEAD")).toBe(checkpoint?.base ?? "")
})

/** Checkout removals refused during a run, and the restore of the real Git runner. */
interface RemovalFaults {
  /** Task checkout removals refused: only the first is. */
  refused: () => number
  /** The checkpoint phase each refused integration checkout removal saw. */
  phases: Array<string | undefined>
  restore: () => void
}

/**
 * Refuse the first landed task checkout's removal and every integration checkout removal, recording the phase
 * the checkpoint held when the latter was asked. The two targets are disjoint checkouts.
 */
async function failCheckoutRemovals(root: string): Promise<RemovalFaults> {
  const gitModule = await import("@makina/core/git.ts")
  const original = gitModule.gitOk
  const integration = join(root, INTEGRATION_WORKTREE_PATH)
  const taskCheckouts = join(root, `.makina/factory/${PLAN_SLUG}/wt/`)
  let refused = 0
  const phases: Array<string | undefined> = []
  const stub = spyOn(gitModule, "gitOk").mockImplementation(async (cwd, args, options) => {
    const [command, action, force, path] = args
    if (cwd === root && args.join(" ") === `worktree remove --force ${integration}`) {
      phases.push((await loadCheckpoint(root, PLAN_SLUG))?.phase)
      throw new Error("simulated integration checkout removal failure")
    }
    if (
      cwd === root &&
      `${command} ${action} ${force}` === "worktree remove --force" &&
      path?.startsWith(taskCheckouts) &&
      path !== integration &&
      refused === 0
    ) {
      refused += 1
      throw new Error("simulated worktree removal failure")
    }
    return original(cwd, args, options)
  })
  return { refused: () => refused, phases, restore: () => stub.mockRestore() }
}

test("a failed landed-checkout cleanup cannot split the landing record from the checkpoint, and plan landing persists the landed phase before its logged best-effort cleanup", async () => {
  const h = await harness("landing-cleanup-failures", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  const faults = await failCheckoutRemovals(h.root)
  let report: string
  try {
    report = await h.run()
  } finally {
    faults.restore()
  }
  expect(faults.refused()).toBe(1)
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
  // The integration cleanup ran only after the landed phase was durable.
  expect(faults.phases).toEqual(["landed"])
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
  const h = await harness(
    "verdict-retry-milestone",
    "true",
    {
      develop: DEVELOP,
      review: () => {
        if (malformed) {
          return verdictReply("ACCEPT")
        }
        malformed = true
        return "Looks fine to me."
      },
    },
    { secondTask: true },
  )
  // Every milestone the run publishes, recorded as it is sent.
  const activityModule = await import("@makina/core/sessionActivity.ts")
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

test("failed sessions are stopped and retained while retry budgets reset and the architect keeps the task", async () => {
  const state = { broken: true }
  const isBroken = (): boolean => state.broken
  const briefings: string[] = []
  const h = await harness(
    "developer-error",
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
        if (prompt.includes("# Task 0101-add-math-functions")) {
          briefings.push(prompt)
        }
        return devWork(prompt)
      },
      review: ACCEPT,
    },
    { configText: MODELS_ALL },
  )
  h.config.agentRetries = 1
  h.config.agentRetryBackoffMs = 1
  expect(await h.run()).toStartWith("failed:")
  expect(h.api.interrupted).toHaveLength(h.api.created.length)
  state.broken = false
  expect(await h.run()).toStartWith("completed:")
  expect(briefings.length).toBeGreaterThan(0)
  for (const briefing of briefings) {
    expect(briefing).toContain("model unavailable")
    expect(briefing).toContain("architect model unavailable")
  }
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
