import { expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, taskWorktreePath } from "@makina/core/checkpoint.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { type LiveTaskRetryOutcome, retryLiveTask } from "@makina/core/liveTaskRetry.ts"
import { returnCommands } from "@makina/core/taskCheckoutLeft.ts"
import { failedReport } from "@makina/core/test/developerReport.ts"
import { sh } from "@makina/core/test/execution.ts"
import { required } from "@makina/core/test/required.ts"
import { PLAN_SLUG } from "./factoryE2eConflictHelpers.ts"
import { VIABLE } from "./factoryE2eConsultation.ts"
import { FACTORY_TEST_TIMEOUT_MS, registerFactoryE2eHooks } from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { ACCEPT, devWork } from "./factoryE2eScripts.ts"
import {
  everCommitted,
  runUnrestorable,
  STRAY_FILE,
  strayOnReview,
  UNSTOPPABLE,
  unstoppableConsultation,
} from "./factoryE2eUnrestored.ts"

registerFactoryE2eHooks()

const FAILING = "add-math-functions"
const RUNNING = "add-negate-function"

const failed = (): string => failedReport("A structural blocker", ["Tried"], ["It fails"])

test(
  "a task that failed is retried in its live run with a fresh budget and lands",
  async () => {
    const outcomes: LiveTaskRetryOutcome[] = []
    let takeovers = 0
    const retry = (id: string) => retryLiveTask(h.root, PLAN_SLUG, id)
    const h = await harness(
      "live-retry",
      "true",
      {
        develop: async ({ prompt }) => {
          if (prompt.includes("# Task 0101-")) {
            return failed()
          }
          // The one worker runs this task after the first one failed, so the run is still live.
          outcomes.push(await retry(RUNNING), await retry("no-such-task"))
          outcomes.push(await retry(FAILING), await retry(FAILING))
          return devWork(prompt)
        },
        takeover: ({ prompt }) => {
          if (!prompt.includes("# Task 0101-")) {
            return devWork(prompt)
          }
          takeovers += 1
          if (takeovers === 1) {
            return failed()
          }
          return devWork(prompt)
        },
        review: ACCEPT,
      },
      { independent: true },
    )
    expect(await h.run()).toStartWith("completed:")
    // A running task has not failed, an unknown one is named, and a queued retry is not repeated.
    expect(outcomes).toEqual(["not-failed", "unknown-task", "retried", "not-failed"])
    expect(takeovers).toBe(2)
    expect(h.logs).toContainEqual(expect.stringContaining(`task ${FAILING}: retry requested`))
    expect(h.logs).toContainEqual(expect.stringContaining("retrying with a fresh budget"))
    const retried = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[FAILING]
    expect(retried?.stage).toBe("done")
    // The one retry that was claimed is in the task's retry history, once.
    expect(retried?.retryFailures).toHaveLength(1)
    // Once the run ended, nothing registers a retry for it.
    expect(await retry(FAILING)).toBe("not-live")
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a retry whose setup refuses is not recorded in the task's retry history",
  async () => {
    const steps: unknown[] = []
    const h = await harness(
      "live-retry-setup-refused",
      "true",
      {
        develop: async ({ prompt }) => {
          if (prompt.includes("# Task 0101-")) {
            return failed()
          }
          if (steps.length === 0) {
            // The failed task's checkout is left on a branch that is not its own, so its setup refuses.
            const checkout = taskWorktreePath(h.root, PLAN_SLUG, FAILING)
            steps.push((await sh(checkout, "git checkout -q -b stray")).code)
            steps.push(await retryLiveTask(h.root, PLAN_SLUG, FAILING))
          }
          return devWork(prompt)
        },
        takeover: ({ prompt }) => {
          if (prompt.includes("# Task 0101-")) {
            return failed()
          }
          return devWork(prompt)
        },
        review: ACCEPT,
      },
      { independent: true },
    )
    const report = await h.run().catch((error: unknown) => String(error))
    expect(steps).toEqual([0, "retried"])
    expect(report).toContain(`task ${FAILING} setup: worktree:`)
    expect(report).toContain("is on branch stray")
    const saved = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[FAILING]
    expect(saved?.retryFailures ?? []).toEqual([])
  },
  FACTORY_TEST_TIMEOUT_MS,
)

/** The failed task as its checkpoint saves it, with the commit its checkout is at. */
async function failedCheckout(h: Harness) {
  const task = required((await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[FAILING], "the task")
  return { ...task, head: await revParse(task.worktree, "HEAD") }
}

test(
  "a retry of a task whose checkout the host left as found is answered with the refusal and leaves the live run as it was, and is taken once the checkout is clean",
  async () => {
    const answers: unknown[] = []
    const h: Harness = await harness(
      "live-retry-left-checkout",
      "true",
      {
        develop: async ({ prompt }) => {
          // The one worker runs this task after the first one failed, so the run is still live.
          if (!prompt.includes("# Task 0101-") && answers.length === 0) {
            const { worktree, branch, head } = await failedCheckout(h)
            answers.push(
              `refused: the host left the checkout ${worktree} of ${branch} as it found it and commits nothing in it: its reviewer changed it and the host could not restore the reviewed snapshot. Inspect what it holds, then return it to ${head}, dropping whatever ${branch} holds past it (in that checkout: ${returnCommands(branch, head)}) and run the plan again or retry the task; a clean checkout at that commit is used again`,
            )
            answers.push(await retryLiveTask(h.root, PLAN_SLUG, FAILING))
            answers.push((await failedCheckout(h)).stage)
            await rm(join(worktree, STRAY_FILE))
            answers.push(await retryLiveTask(h.root, PLAN_SLUG, FAILING))
          }
          return devWork(prompt)
        },
        takeover: ({ prompt }) => devWork(prompt),
        review: strayOnReview(1),
      },
      { independent: true },
    )
    const report = await runUnrestorable(h).catch((error: unknown) => String(error))
    // The refused retry queued nothing: the task stayed failed, so the retry after it was taken.
    expect(answers.slice(1)).toEqual([{ refused: answers[0] }, "failed", "retried"])
    expect(report).toStartWith("completed:")
    const retried = (await loadCheckpoint(h.root, PLAN_SLUG))?.tasks[FAILING]
    expect(retried?.stage).toBe("done")
    expect(retried?.checkoutLeft).toBeUndefined()
    expect(await everCommitted(h, "main")).not.toContain(STRAY_FILE)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a retry of a task whose consultation's session was not confirmed stopped is refused while its run lives, though the checkout is clean",
  async () => {
    const answers: LiveTaskRetryOutcome[] = []
    const h: Harness = await harness(
      "live-retry-unconfirmed-session",
      "true",
      {
        develop: async ({ prompt }) => {
          if (prompt.includes("# Task 0101-")) {
            return failed()
          }
          if (answers.length === 0) {
            answers.push(await retryLiveTask(h.root, PLAN_SLUG, FAILING))
          }
          return devWork(prompt)
        },
        architect: () => VIABLE,
        review: ACCEPT,
      },
      { independent: true },
    )
    const unstopped = unstoppableConsultation(h)
    const report = await h.run().catch((error: unknown) => String(error))
    const session = required(unstopped(), "the session the host could not stop")
    const { worktree, branch, head, stage, checkoutLeft } = await failedCheckout(h)
    expect(answers).toEqual([
      {
        refused: `refused: the host left the checkout ${worktree} of ${branch} as it found it and commits nothing in it: the read-only architect consultation session ${session} could not be confirmed stopped (cannot confirm interruption of a role session: ${UNSTOPPABLE}). That session may still write there, so no retry of the task in the run that left it uses the checkout. Once that run has ended, inspect what the checkout holds, then return it to ${head}, dropping whatever ${branch} holds past it (in that checkout: ${returnCommands(branch, head)}) and run the plan again; a clean checkout at that commit is used again`,
      },
    ])
    expect(report).toStartWith("failed:")
    expect(stage).toBe("failed")
    expect(checkoutLeft?.session).toBe(session)
    expect(await gitOk(worktree, ["status", "--porcelain"])).toBe("")
  },
  FACTORY_TEST_TIMEOUT_MS,
)
