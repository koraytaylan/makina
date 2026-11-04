import { expect, spyOn, test } from "bun:test"
import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { gitOk } from "../src/git.ts"
import { sh } from "./execution.ts"
import { lastBaseSubject, PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import {
  AMENDMENT_SESSIONS_BEFORE_ROUND_RESTART,
  FACTORY_TEST_TIMEOUT_MS,
  PLAN_RECORD_PATH,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import {
  criterionFileOf,
  PROTECTED_CRITERION_REJECT,
  recordAmendmentAuthorization,
  seedOwnerAuthorization,
} from "./factoryE2eProtectedHelpers.ts"
import { ACCEPT, checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test("a failed activity update after the landed checkpoint never rewrites the landed run", async () => {
  const h = await harness("landed-activity-failure", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    integration: ACCEPT,
  })
  const progress = await import("../src/progress.ts")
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
    integration: ACCEPT,
  })
  const progress = await import("../src/progress.ts")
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

test("an amendment architect that loses every replacement session refunds the escalation for the restarted round", async () => {
  let amendments = 0
  const h = await harness("amendment-refunded", "true", {
    develop: DEVELOP,
    review: ACCEPT,
    // The restarted round re-reviews the unchanged head through the final delta closure.
    integration: ({ ordinal }) => {
      if (ordinal === 1) {
        return PROTECTED_CRITERION_REJECT()
      }
      return verdictReply("ACCEPT")
    },
    finalIntegration: PROTECTED_CRITERION_REJECT,
    amendment: async ({ prompt }) => {
      amendments += 1
      if (amendments <= AMENDMENT_SESSIONS_BEFORE_ROUND_RESTART) {
        throw new Error("Session.NotFoundError: amendment architect deleted")
      }
      const criterion = criterionFileOf(prompt)
      await writeFile(criterion, `${await readFile(criterion, "utf8")}\nAmended criterion.\n`)
      await recordAmendmentAuthorization(prompt)
      return "Applied the recorded amendment."
    },
  })
  await seedOwnerAuthorization(h.root)
  expect(await h.run()).toStartWith("completed:")
  expect(amendments).toBe(AMENDMENT_SESSIONS_BEFORE_ROUND_RESTART + 1)
  expect(h.logs.some((line) => line.includes("the escalation is refunded"))).toBe(true)
  // The refunded escalation is spent exactly once, by the amendment that was actually judged.
  expect((await loadCheckpoint(h.root, PLAN_SLUG))?.integration).toMatchObject({
    amendmentAttempts: 1,
  })
  expect(
    await readFile(join(h.root, PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md"), "utf8"),
  ).toContain("Amended criterion.")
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
    integration: ACCEPT,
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
      integration: ACCEPT,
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
