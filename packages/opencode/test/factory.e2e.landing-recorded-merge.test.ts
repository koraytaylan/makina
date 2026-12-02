/**
 * The landing retry against a Git that meets a held index lock only after it recorded the merge
 * (2.43 does): it exits 1 without a conflict and leaves `MERGE_HEAD` over an unchanged checkout.
 * The merges here are refused that way whatever Git runs the suite.
 */
import { expect, spyOn, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { resolveRevision } from "@makina/core/gitRepository.ts"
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

const TASK = "add-math-functions"
/** What the older Git prints when it cannot take the index lock at the end of a merge. */
const UNWRITTEN_INDEX = "error: Unable to write index."
/** The message of the one landing these tests refuse; the plan's other task lands untouched. */
const LANDING_MESSAGE = `chore: land task ${TASK}`
const RETRY_LOG = "refused the plan-branch merge"
const UNTRACKED = ["status", "--porcelain", "--untracked-files=all"]

/** What a test arranged around the landing merges of {@link TASK}. */
interface Arranged {
  readonly merges: () => number
  readonly restore: () => void
}

async function gitPath(checkout: string, name: string): Promise<string> {
  return resolve(checkout, (await gitOk(checkout, ["rev-parse", "--git-path", name])).trim())
}

/**
 * Refuse the first `held` landing merges of {@link TASK} as the older Git does: the merge is recorded in
 * `MERGE_HEAD`, nothing is merged, and Git exits 1 without a conflict. `leave` runs after the
 * record is written, for whatever else such a merge left in the checkout. Later merges are Git's.
 */
function recordWithoutMerging(
  integration: string,
  held: number,
  leave: (merge: number) => Promise<unknown> = () => Promise.resolve(),
): Arranged {
  const realMerge = mergeModule.mergeBranch
  let merges = 0
  const merge = spyOn(mergeModule, "mergeBranch").mockImplementation(
    async (cwd, branch, message) => {
      if (cwd !== integration || message !== LANDING_MESSAGE) {
        return realMerge(cwd, branch, message)
      }
      merges += 1
      if (merges > held) {
        const result = await realMerge(cwd, branch, message)
        await leave(merges)
        return result
      }
      await writeFile(await gitPath(integration, "MERGE_HEAD"), `${branch}\n`)
      await leave(merges)
      return { code: 1, stdout: "", stderr: UNWRITTEN_INDEX, conflicts: [] }
    },
  )
  return { merges: () => merges, restore: () => merge.mockRestore() }
}

/** One run of the fixture plan with its plan-checkout merges as `arrange` leaves them. */
async function runArranged(name: string, arrange: (integration: string) => Arranged) {
  const h = await harness(name, "true", { develop: DEVELOP, review: ACCEPT })
  const integration = join(h.root, INTEGRATION_WORKTREE_PATH)
  const arranged = arrange(integration)
  try {
    const report = await h.run()
    const task = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[TASK]
    const retried = h.logs.some((line) => line.includes(RETRY_LOG))
    return { integration, merges: arranged.merges(), report, retried, task }
  } finally {
    arranged.restore()
  }
}

test(
  "a merge Git recorded but never started is cleared, tried again and lands",
  async () => {
    const run = await runArranged("landing-recorded-merge", (checkout) =>
      recordWithoutMerging(checkout, 1),
    )
    expect(run.merges).toBe(2)
    expect(run.report).not.toContain("task landing failed")
    expect(run.task?.stage).toBe("done")
    // The refused merge was never a judged landing attempt, so it spent no merge budget.
    expect(run.task?.mergeAttempts).toBe(1)
    expect(run.retried).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a merge Git keeps recording without starting fails the task after its bounded retries and leaves no merge recorded",
  async () => {
    const run = await runArranged("landing-recorded-merge-held", (checkout) =>
      recordWithoutMerging(checkout, Number.POSITIVE_INFINITY),
    )
    expect(run.merges).toBe(MAX_REFUSED_MERGE_RETRIES + 1)
    expect(run.report).toContain("task landing failed")
    expect(run.report).toContain("Unable to write index")
    expect(run.task?.stage).toBe("failed")
    expect(await resolveRevision(run.integration, "MERGE_HEAD")).toBeUndefined()
    expect(await gitOk(run.integration, UNTRACKED)).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a recorded merge that changed the checkout is not tried again",
  async () => {
    const run = await runArranged("landing-recorded-merge-dirty", (checkout) =>
      recordWithoutMerging(checkout, Number.POSITIVE_INFINITY, () =>
        writeFile(join(checkout, "half-merged.txt"), "left by the merge\n"),
      ),
    )
    expect(run.merges).toBe(1)
    expect(run.report).toContain("task landing failed")
    expect(run.task?.stage).toBe("failed")
    expect(run.retried).toBe(false)
    expect(await gitOk(run.integration, UNTRACKED)).toBe("?? half-merged.txt\n")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a merge record Git cannot remove while the index lock is still held is removed by a later attempt, and the task lands",
  async () => {
    // The lock outlives the first refusal and the attempt to remove its record, as another
    // process's would. Git itself then refuses the second merge for the record still there, the
    // lock is released, and the third attempt meets a checkout the record was removed from.
    const run = await runArranged("landing-recorded-merge-locked", (checkout) =>
      recordWithoutMerging(checkout, 1, async (merge) => {
        const lock = await gitPath(checkout, "index.lock")
        if (merge === 1) {
          return writeFile(lock, "")
        }
        return rm(lock, { force: true })
      }),
    )
    expect(run.merges).toBe(MAX_REFUSED_MERGE_RETRIES)
    expect(run.report).not.toContain("task landing failed")
    expect(run.task?.stage).toBe("done")
    expect(run.task?.mergeAttempts).toBe(1)
  },
  FACTORY_TEST_TIMEOUT_MS,
)
