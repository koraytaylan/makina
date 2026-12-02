import { expect, spyOn, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { MAX_REFUSED_MERGE_RETRIES } from "@makina/core/taskLanding.ts"
import { INTEGRATION_WORKTREE_PATH, PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  mergeModule,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"

registerFactoryE2eHooks()

/**
 * Git's own words for an index lock another process holds, which the report quotes. They differ by
 * version: "Unable to create '<path>/index.lock': File exists." or "Unable to write index.".
 */
const HELD_INDEX_LOCK = /Unable to (?:create '.*index\.lock'|write index)/u

/**
 * Hold the plan checkout's index lock, as another Git process would, around the
 * first `held` plan-checkout merges, so Git itself refuses each before it starts.
 */
function holdIndexLock(integration: string, held: number) {
  const realMerge = mergeModule.mergeBranch
  let refused = 0
  const merge = spyOn(mergeModule, "mergeBranch").mockImplementation(
    async (cwd, branch, message) => {
      if (cwd !== integration || refused >= held) {
        return realMerge(cwd, branch, message)
      }
      const lock = resolve(
        integration,
        (await gitOk(integration, ["rev-parse", "--git-path", "index.lock"])).trim(),
      )
      await writeFile(lock, "")
      try {
        refused += 1
        return await realMerge(cwd, branch, message)
      } finally {
        await rm(lock)
      }
    },
  )
  return { refused: () => refused, restore: () => merge.mockRestore() }
}

test(
  "a landing merge refused while another process holds the plan checkout's index lock is tried again and lands",
  async () => {
    const h = await harness("landing-index-lock", "true", { develop: DEVELOP, review: ACCEPT })
    const lock = holdIndexLock(join(h.root, INTEGRATION_WORKTREE_PATH), 1)
    let report: string
    try {
      report = await h.run()
    } finally {
      lock.restore()
    }
    expect(lock.refused()).toBe(1)
    expect(report).not.toContain("task landing failed")
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("done")
    // The refused merge was never a judged landing attempt, so it spent no merge budget.
    expect(task?.mergeAttempts).toBe(1)
    expect(h.logs.some((line) => line.includes("refused the plan-branch merge"))).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a landing merge Git keeps refusing before it starts fails the task after its bounded retries",
  async () => {
    const h = await harness("landing-index-lock-held", "true", { develop: DEVELOP, review: ACCEPT })
    const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
    const lock = holdIndexLock(integration, Number.POSITIVE_INFINITY)
    let report: string
    try {
      report = await h.run()
    } finally {
      lock.restore()
    }
    expect(lock.refused()).toBe(MAX_REFUSED_MERGE_RETRIES + 1)
    expect(report).toContain("task landing failed")
    expect(report).toMatch(HELD_INDEX_LOCK)
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks["add-math-functions"]
    expect(task?.stage).toBe("failed")
    expect(task?.mergeAttempts).toBe(1)
    expect(await gitOk(integration, ["status", "--porcelain", "--untracked-files=all"])).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
