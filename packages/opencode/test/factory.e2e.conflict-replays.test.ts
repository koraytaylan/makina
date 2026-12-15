import { expect, spyOn, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { failedReport, planBlockerReport } from "@makina/core/test/developerReport.ts"
import {
  conflictingReadmeHarness,
  INTEGRATION_WORKTREE_PATH,
  isPlanHeadReplayMerge,
  isTaskLandingMerge,
  PLAN_SLUG,
} from "./factoryE2eConflictHelpers.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  mergeModule,
  registerFactoryE2eHooks,
  TASK_FAILED_LOG,
  TASK_FAILED_MILESTONE,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, checkoutOf, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

test(
  "a setext heading underline in a resolved file is not mistaken for a conflict marker",
  async () => {
    let resolutions = 0
    const h = await conflictingReadmeHarness("conflict-setext", async ({ prompt }) => {
      resolutions += 1
      await writeFile(
        join(checkoutOf(prompt), "bun.lock"),
        "mathmod and mathops\n=======\n\nBoth modules.\n",
      )
      return "Resolved with a setext heading."
    })
    expect(await h.run()).toStartWith("completed:")
    expect(resolutions).toBe(1)
    expect(await Bun.file(join(h.root, "bun.lock")).text()).toContain("=======\n")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a modify/delete conflict resolved by deleting the file lands without a retry",
  async () => {
    let resolutions = 0
    const h = await conflictingReadmeHarness(
      "conflict-delete",
      async ({ prompt }) => {
        resolutions += 1
        await rm(join(checkoutOf(prompt), "bun.lock"), { force: true })
        return "Resolved by deleting bun.lock."
      },
      (prompt) => {
        if (prompt.includes("0101-")) {
          return writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod revised\n")
        }
        return rm(join(checkoutOf(prompt), "bun.lock"))
      },
    )
    expect(await h.run()).toStartWith("completed:")
    expect(resolutions).toBe(1)
    expect(await pathPresent(join(h.root, "bun.lock"))).toBe(false)
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    expect(tasks.every((task) => (task.developerFailureCount ?? 0) === 0)).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a lost conflict worker restarts the landing on the session budget without a developer retry or a merge attempt",
  async () => {
    const h = await conflictingReadmeHarness(
      "conflict-lost-worker",
      async ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          throw new Error("Session.NotFoundError: conflict worker deleted")
        }
        await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
        return "Resolved without git writes."
      },
    )
    expect(await h.run()).toStartWith("completed:")
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    expect(tasks.map((task) => task.transientRetries).sort()).toEqual([0, 1])
    // One landing that conflicted and the one that landed, as without the loss.
    expect(tasks.map((task) => task.mergeAttempts).sort()).toEqual([1, 2])
    expect(tasks.every((task) => (task.developerFailureCount ?? 0) === 0)).toBe(true)
    expect(tasks.every((task) => task.stage === "done")).toBe(true)
    expect(h.logs.some((line) => line.includes("Task checkout changed after review"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a lost conflict worker after a reviewed conflict replay lands on the replay's accepted snapshot",
  async () => {
    let resolutions = 0
    const h = await harness("conflict-lost-after-replay", "true", {
      develop: DEVELOP,
      review: ACCEPT,
      resolve: async ({ prompt }) => {
        resolutions += 1
        if (resolutions === 2) {
          throw new Error("Session.NotFoundError: conflict worker deleted")
        }
        await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod resolved\n")
        return "Resolved without git writes."
      },
    })
    const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
    const gitModule = await import("@makina/core/git.ts")
    const originalMerge = mergeModule.mergeBranch
    const originalGitOk = gitModule.gitOk
    let planMerges = 0
    // The first two landings of the first task conflict; each replay into the task checkout
    // reports a conflict without starting a real merge, so aborting it is a no-op.
    const merge = spyOn(mergeModule, "mergeBranch").mockImplementation((cwd, branch, message) => {
      if (cwd === integration && isTaskLandingMerge(message)) {
        planMerges += 1
        if (planMerges <= 2) {
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr: "CONFLICT (simulated)",
            conflicts: ["bun.lock"],
          })
        }
      }
      if ((branch.startsWith("plan/") || isPlanHeadReplayMerge(message)) && planMerges <= 2) {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: "CONFLICT (simulated)",
          conflicts: ["bun.lock"],
        })
      }
      return originalMerge(cwd, branch, message)
    })
    const abort = spyOn(gitModule, "gitOk").mockImplementation((cwd, args, options) => {
      if (args[0] === "merge" && args[1] === "--abort" && planMerges <= 2) {
        return Promise.resolve("")
      }
      return originalGitOk(cwd, args, options)
    })
    try {
      expect(await h.run()).toStartWith("completed:")
    } finally {
      merge.mockRestore()
      abort.mockRestore()
    }
    // The third landing merges for real, so only the first two conflicts need a worker.
    expect(resolutions).toBe(2)
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("done")
    expect(task?.transientRetries).toBe(1)
    expect(task?.developerFailureCount ?? 0).toBe(0)
    expect(h.logs.some((line) => line.includes("Task checkout changed after review"))).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a plan blocker reported during conflict resolution goes straight to one architect",
  async () => {
    const h = await conflictingReadmeHarness(
      "conflict-plan-blocker",
      async ({ prompt, ordinal }) => {
        if (ordinal === 1) {
          return planBlockerReport(
            "Both headings are frozen by the contract",
            ["Inspected both sides"],
            ["The contract forbids both"],
          )
        }
        expect(prompt).toContain("Both headings are frozen by the contract")
        await writeFile(join(checkoutOf(prompt), "bun.lock"), "# mathmod and mathops\n")
        return "Resolved both headings within the contract."
      },
    )
    expect(await h.run()).toStartWith("completed:")
    const resolvers = h.api.created.filter((entry) =>
      String(entry.title).includes("— conflict resolution · "),
    )
    expect(resolvers.map((entry) => String(entry.title).split(":")[0])).toEqual([
      "Developer",
      "Architect",
    ])
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    const escalated = tasks.filter((task) => task.architectTakenOver)
    expect(escalated).toHaveLength(1)
    expect(escalated[0]?.developerFailureCount ?? 0).toBe(0)
    expect(escalated[0]?.developerFailures?.[0]?.evidence).toContain("Plan contract blocker")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "an exhausted conflict replay records the task failure exactly once",
  async () => {
    const h = await conflictingReadmeHarness("conflict-terminal-once", () =>
      failedReport("Cannot reconcile the headings", ["Inspected both"], ["Conflicts remain"]),
    )
    h.config.developerRetries = 0
    const report = await h.run()
    expect(report).toStartWith("failed: task(s)")
    const failures = h.api.activity.filter((entry) =>
      TASK_FAILED_MILESTONE.test(String(entry.text)),
    )
    expect(failures).toHaveLength(1)
    expect(String(failures[0]?.text)).toContain("Architect takeover failed at develop")
    expect(h.logs.filter((line) => TASK_FAILED_LOG.test(line))).toHaveLength(1)
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    expect(tasks.map((task) => task.stage).sort()).toEqual(["done", "failed"])
  },
  FACTORY_TEST_TIMEOUT_MS,
)
