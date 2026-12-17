import { expect, spyOn, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { sh } from "@makina/core/test/execution.ts"
import { STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { lastBaseSubject, PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "stuck task and plan gate notices leave live rows and outcomes intact",
  async () => {
    const rows: string[] = []
    const h = await harness(
      "slow-gate-notices",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      {
        onTaskStage: (event) => {
          if ("agent" in event && event.agent.kind === "gate") {
            rows.push(`${event.task} ${event.agent.state}`)
          }
        },
      },
    )
    const held = Promise.withResolvers<void>()
    const requests: AbortSignal[] = []
    const outcomes: string[] = []
    h.api.synthetic = (input, options?: { signal?: AbortSignal }) => {
      const metadata = input.metadata as { stage?: string; passed?: boolean }
      if (metadata.stage === "gate" && options?.signal) {
        if (metadata.passed === undefined) {
          requests.push(options.signal)
          return held.promise
        }
        outcomes.push(String(input.description))
      }
      return Promise.resolve()
    }
    const run = h.run()
    try {
      expect(await within(run, "gate sweeps while chat is stalled", STEP_WAIT_MS)).toStartWith(
        "completed:",
      )
      expect(requests).toHaveLength(2)
      expect(requests.every((signal) => signal.aborted)).toBe(true)
      expect(rows).toEqual(
        expect.arrayContaining([
          "add-math-functions running",
          "add-math-functions done",
          "integration done",
        ]),
      )
      expect(outcomes).toEqual([
        expect.stringContaining("Task add-math-functions:"),
        expect.stringContaining("Final plan gates passed"),
      ])
    } finally {
      held.resolve()
      await within(run, "factory cleanup", STEP_WAIT_MS)
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stalled task notice releases its worker for dependent work and the run settles its completion notices",
  async () => {
    const held = Promise.withResolvers<void>()
    const dependent = Promise.withResolvers<void>()
    const h = await harness(
      "slow-task-notices",
      "true",
      {
        develop: ({ task, prompt }) => {
          if (task === "0102-add-negate-function") {
            dependent.resolve()
          }
          return devWork(prompt)
        },
        review: ACCEPT,
      },
      { secondTask: true },
    )
    const signals: AbortSignal[] = []
    const done: string[] = []
    h.api.synthetic = (input, options?: { signal?: AbortSignal }) => {
      const { task, stage } = input.metadata as { task?: string; stage?: string }
      if (task === "add-math-functions" && stage === "develop" && options?.signal) {
        signals.push(options.signal)
        return held.promise
      }
      if (stage === "done" && String(input.description).startsWith(`Task ${task} done:`)) {
        done.push(String(task))
        return held.promise
      }
      return Promise.resolve()
    }
    const run = h.run()
    try {
      await within(dependent.promise, "dependent developer while chat is stalled", STEP_WAIT_MS)
      expect(signals).toHaveLength(1)
      expect(signals[0]?.aborted).toBe(true)
      expect(done).toEqual(["add-math-functions"])
    } finally {
      held.resolve()
      await within(run, "factory cleanup", STEP_WAIT_MS)
    }
    expect(await run).toStartWith("completed:")
    expect(done).toEqual(["add-math-functions", "add-negate-function"])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "one bounded drain names undelivered task outcomes and leaves the verified run completed",
  async () => {
    const h = await harness("stuck-outcome-notice", "true", { develop: DEVELOP, review: ACCEPT })
    const held = Promise.withResolvers<void>()
    const signals: AbortSignal[] = []
    h.api.synthetic = (input, options?: { signal?: AbortSignal }) => {
      if (
        String(input.description).startsWith("Task add-math-functions done:") &&
        options?.signal
      ) {
        signals.push(options.signal)
        return held.promise
      }
      return Promise.resolve()
    }
    const run = h.run()
    try {
      const report = await within(run, "bounded outcome delivery", STEP_WAIT_MS)
      expect(report).toStartWith("completed:")
      expect(report).toContain("chat delivery did not finish for 1 task outcome(s)")
      expect(signals).toHaveLength(1)
      expect(signals[0]?.aborted).toBe(true)
    } finally {
      held.resolve()
      await within(run, "factory cleanup", STEP_WAIT_MS)
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** Activity writes that reject, and the restore of the real writer. */
interface ActivityFaults {
  rejected: string[]
  restore: () => void
}

/**
 * Reject the awaited pre-landing activity updates (gates and landing, before any task completed) and the landing
 * update after the landed checkpoint, recording each pre-landing stage refused. The two faults hit disjoint
 * snapshots, so each still observes its own failure.
 */
async function failActivityUpdates(): Promise<ActivityFaults> {
  const progress = await import("@makina/core/progress.ts")
  const original = progress.writeFactoryActivity
  const rejected: string[] = []
  const write = spyOn(progress, "writeFactoryActivity").mockImplementation(
    (root, slug, activity) => {
      if (activity.stage === "landing" && activity.completed === 1) {
        return Promise.reject(new Error("activity disk full"))
      }
      // Detached reporter snapshots share these stages; they swallow their own
      // failures silently, so only the awaited host snapshots are counted below.
      if (
        activity.completed === 0 &&
        (activity.stage === "gates" || activity.stage === "landing")
      ) {
        rejected.push(activity.stage)
        return Promise.reject(new Error("activity disk full"))
      }
      return original(root, slug, activity)
    },
  )
  return { rejected, restore: () => write.mockRestore() }
}

test("failed pre-landing activity updates are logged and never fail an accepted run, and a failed activity update after the landed checkpoint never rewrites the landed run", async () => {
  const h = await harness("activity-failures", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  const faults = await failActivityUpdates()
  try {
    expect(await h.run()).toStartWith(`completed: plan ${PLAN_SLUG}`)
  } finally {
    faults.restore()
  }
  expect(faults.rejected).toEqual(expect.arrayContaining(["gates", "landing"]))
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
  expect(h.logs.some((line) => line.includes("landed activity update failed"))).toBe(true)
  const logged = h.logs.filter((line) =>
    line.includes(`Factory ${PLAN_SLUG}: activity update failed: activity disk full`),
  )
  expect(logged.length).toBeGreaterThanOrEqual(2)
  expect(await lastBaseSubject(h.root)).toStartWith("chore: land plan")
})

test("a task worker that switches its checkout to another branch fails closed before gates, review or landing", async () => {
  const h = await harness("task-switched-branch", "true", {
    develop: async ({ prompt }) => {
      if (prompt.includes("# Task 0101-add-math-functions")) {
        await sh(checkoutOf(prompt), "git switch -q -c other")
      }
      return devWork(prompt)
    },
    review: ACCEPT,
  })
  const report = await h.run()
  expect(report).toStartWith("failed:")
  expect(report).toContain(
    `is on branch other, not its owned branch makina/${PLAN_SLUG}/add-math-functions; refusing to run task gates`,
  )
  expect(
    h.api.created.some(
      (entry) =>
        String(entry.title).includes("0101-add-math-functions") &&
        String(entry.title).startsWith("Reviewer:"),
    ),
  ).toBe(false)
  expect(await gitOk(h.root, ["log", "--all", "--format=%s"])).not.toContain(
    "chore: land task add-math-functions",
  )
  expect(await lastBaseSubject(h.root)).not.toStartWith("chore: land plan")
})

test(
  "a developer edit outside the task's exact touches fails the gate, and the retry removes it",
  async () => {
    const h = await harness("scope-gate", "true", {
      develop: async ({ task, ordinal, prompt }) => {
        if (task !== "0101-add-math-functions") {
          return devWork(prompt)
        }
        if (ordinal === 1) {
          await writeFile(join(checkoutOf(prompt), "notes.md"), "stray\n")
          return devWork(prompt)
        }
        await rm(join(checkoutOf(prompt), "notes.md"), { force: true })
        return devWork(prompt)
      },
      review: ACCEPT,
    })
    expect(await h.run()).toStartWith("completed:")
    expect(
      h.api.prompts.some((prompt) =>
        prompt.includes("Changes outside this task's touches are refused: notes.md"),
      ),
    ).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
