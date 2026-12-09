import { expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint } from "@makina/core/checkpoint.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { returnCommands } from "@makina/core/taskCheckoutLeft.ts"
import { required } from "@makina/core/test/required.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { savedTask } from "./factoryE2eConsultation.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { checkoutOf, DEVELOP, devWork, verdictReply } from "./factoryE2eScripts.ts"
import { interruptedByKillSwitch } from "./factoryE2eTaskHelpers.ts"
import {
  everCommitted,
  leaveStrayFile,
  runUnrestorable,
  STRAY_FILE,
  strayOnReview,
} from "./factoryE2eUnrestored.ts"

registerFactoryE2eHooks()

/** What the checkpoint says happened to a task checkout its reviewer changed. */
const REVIEWER_LEFT = "its reviewer changed it and the host could not restore the reviewed snapshot"

/** The review of a run of two conflicting tasks that judges the conflict replay: the third. */
const REPLAY_REVIEW = 3

/** The refusal of a task checkout the host left as found, as a run's admission words it. */
function leftRefusal(task: { worktree: string; branch: string }, head: string): string {
  return `the host left the checkout ${task.worktree} of ${task.branch} as it found it and commits nothing in it: ${REVIEWER_LEFT}. Inspect what it holds, then return it to ${head}, dropping whatever ${task.branch} holds past it (in that checkout: ${returnCommands(task.branch, head)}) and run the plan again or retry the task; a clean checkout at that commit is used again`
}

test(
  "a task reviewer's edit the host cannot undo fails the task, stays out of every commit of the task branch and is left in the checkout",
  async () => {
    const h = await harness("unrestored-review", "true", {
      develop: DEVELOP,
      review: async ({ prompt }) => {
        await leaveStrayFile(checkoutOf(prompt))
        return verdictReply("ACCEPT")
      },
    })
    const result = await runUnrestorable(h)
    expect(result).toStartWith("failed:")
    const task = await savedTask(h)
    expect(task?.stage).toBe("failed")
    expect(await everCommitted(h, task?.branch ?? "")).not.toContain(STRAY_FILE)
    expect(await Bun.file(join(task?.worktree ?? "", STRAY_FILE)).exists()).toBe(true)
    expect(result).toContain("the host could not restore the reviewed snapshot")
    expect(result).toContain("The host left the task checkout as it found it")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop that coincides with a task reviewer's edit the host cannot undo preserves nothing of that checkout in a commit",
  async () => {
    const h: Harness = await harness("unrestored-review-stopped", "true", {
      develop: DEVELOP,
      review: async ({ prompt }) => {
        await leaveStrayFile(checkoutOf(prompt))
        return interruptedByKillSwitch(h.root)
      },
    })
    expect(await runUnrestorable(h)).toStartWith("stopped safely:")
    const task = await savedTask(h)
    expect(await everCommitted(h, task?.branch ?? "")).not.toContain(STRAY_FILE)
    expect(await Bun.file(join(task?.worktree ?? "", STRAY_FILE)).exists()).toBe(true)
    expect(h.logs).toContainEqual(
      expect.stringContaining(
        "task add-math-functions: interrupted work not committed, the checkout is left as found: its reviewer changed it and the host could not restore the reviewed snapshot",
      ),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "the run after a task reviewer's edit the host could not undo is refused with the checkout and what to do there, and goes on once the checkout is clean at the reviewed commit",
  async () => {
    const h = await harness("unrestored-review-next-run", "true", {
      develop: DEVELOP,
      takeover: ({ prompt }) => devWork(prompt),
      review: strayOnReview(1),
    })
    expect(await runUnrestorable(h)).toStartWith("failed:")
    const task = required(await savedTask(h), "the failed task")
    const head = await revParse(task.worktree, "HEAD")
    expect(await h.run()).toBe(`refused: ${leftRefusal(task, head)}`)
    expect(task.checkoutLeft).toEqual({ head, reason: REVIEWER_LEFT })
    expect(await everCommitted(h, task.branch)).not.toContain(STRAY_FILE)
    // A person's own clean-up, proven by a clean checkout at the recorded commit, clears the mark.
    await rm(join(task.worktree, STRAY_FILE))
    expect(await h.run()).toStartWith("completed:")
    expect((await savedTask(h))?.checkoutLeft).toBeUndefined()
    expect(await everCommitted(h, "main")).not.toContain(STRAY_FILE)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a conflict replay's reviewer edit the host cannot undo fails the task, is recorded on its checkpoint and stays out of every commit of the task branch",
  async () => {
    const lockfile = (prompt: string, text: string) =>
      writeFile(join(checkoutOf(prompt), "bun.lock"), text)
    const h = await harness(
      "unrestored-replay-review",
      "true",
      {
        develop: async ({ prompt }) => {
          const reply = await devWork(prompt)
          await lockfile(prompt, `# ${(prompt.includes("0101-") && "mathmod") || "mathops"}\n`)
          return reply
        },
        resolve: async ({ prompt }) => {
          await lockfile(prompt, "# mathmod and mathops\n")
          return "Resolved."
        },
        review: strayOnReview(REPLAY_REVIEW),
      },
      { independent: true, configText: 'base_branch = "main"\nconcurrency = 2\n' },
    )
    const result = await runUnrestorable(h)
    expect(result).toStartWith("failed:")
    const tasks = Object.values((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks ?? {})
    const [failed, ...others] = tasks.filter((task) => task.stage === "failed")
    expect(others).toEqual([])
    expect(await everCommitted(h, failed?.branch ?? "")).not.toContain(STRAY_FILE)
    expect(failed?.checkoutLeft?.reason).toBe(REVIEWER_LEFT)
    expect(await Bun.file(join(failed?.worktree ?? "", STRAY_FILE)).exists()).toBe(true)
    expect(h.logs).toContainEqual(
      expect.stringContaining(
        `failure record not committed, the checkout is left as found: ${REVIEWER_LEFT}`,
      ),
    )
  },
  FACTORY_TEST_TIMEOUT_MS,
)
