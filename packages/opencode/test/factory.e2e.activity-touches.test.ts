import { expect, spyOn, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { sh } from "@makina/core/test/execution.ts"
import { lastBaseSubject, PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a failed activity update after the landed checkpoint never rewrites the landed run", async () => {
  const h = await harness("landed-activity-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  const progress = await import("@makina/core/progress.ts")
  const original = progress.writeFactoryActivity
  const write = spyOn(progress, "writeFactoryActivity").mockImplementation(
    (root, slug, activity) => {
      if (activity.stage === "landing" && activity.completed === 1) {
        return Promise.reject(new Error("activity disk full"))
      }
      return original(root, slug, activity)
    },
  )
  try {
    expect(await h.run()).toStartWith(`completed: plan ${PLAN_SLUG}`)
  } finally {
    write.mockRestore()
  }
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
  expect(h.logs.some((line) => line.includes("landed activity update failed"))).toBe(true)
  expect(await lastBaseSubject(h.root)).toStartWith("chore: land plan")
})

test("failed pre-landing activity updates are logged and never fail an accepted run", async () => {
  const h = await harness("pre-landing-activity-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  const progress = await import("@makina/core/progress.ts")
  const original = progress.writeFactoryActivity
  const rejected: string[] = []
  const write = spyOn(progress, "writeFactoryActivity").mockImplementation(
    (root, slug, activity) => {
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
  try {
    expect(await h.run()).toStartWith(`completed: plan ${PLAN_SLUG}`)
  } finally {
    write.mockRestore()
  }
  expect(rejected).toEqual(expect.arrayContaining(["gates", "landing"]))
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.phase).toBe("landed")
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
