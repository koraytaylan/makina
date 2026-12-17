import { afterEach, describe, expect, test } from "bun:test"
import { loadCheckpoint } from "../src/checkpoint.ts"
import type { Checkpoint, TaskCheckpoint } from "../src/checkpointTypes.ts"
import { gitOk } from "../src/git.ts"
import {
  MAX_RETRIES_PER_FAILURE,
  MAX_TASK_RETRIES,
  recordRetry,
  resolveTaskRetryBudget,
  retryRefusal,
} from "../src/taskRetryHistory.ts"
import { removeFixtures } from "./execution.ts"
import {
  blockerBehindDependency,
  fixture,
  lifecycleDirectories,
  SLUG,
} from "./lifecycleFixtures.ts"

afterEach(() => removeFixtures(lifecycleDirectories.splice(0)))

function failed(reason: string, retryFailures: string[] = []): TaskCheckpoint {
  return { stage: "failed", failureReason: reason, retryFailures } as unknown as TaskCheckpoint
}

describe("the cumulative retry budget of a failed task", () => {
  test("a task with no recorded failure is never refused", () => {
    expect(retryRefusal(undefined)).toBeUndefined()
    expect(retryRefusal({ stage: "failed" } as unknown as TaskCheckpoint)).toBeUndefined()
  })

  test("the first retry of a new failure is granted and recorded", () => {
    const task = failed("gate unit failed: assertion A")
    expect(retryRefusal(task)).toBeUndefined()
    recordRetry(task)
    expect(task.retryFailures).toHaveLength(1)
  })

  test("a failure retried the per-failure limit is refused, however many repairs follow", () => {
    const reason = "gate unit failed: assertion A"
    const task = failed(reason)
    for (let attempt = 0; attempt < MAX_RETRIES_PER_FAILURE; attempt += 1) {
      expect(retryRefusal(task)).toBeUndefined()
      recordRetry(task)
    }
    expect(retryRefusal(task)).toContain("already been retried")
  })

  test("a different failure is not charged with the first one's repeats", () => {
    const task = failed("gate unit failed: assertion B")
    const repeated = failed("gate unit failed: assertion A")
    for (let attempt = 0; attempt < MAX_RETRIES_PER_FAILURE; attempt += 1) {
      recordRetry(repeated)
    }
    expect(retryRefusal(task)).toBeUndefined()
    expect(retryRefusal(repeated)).toContain("already been retried")
  })

  test("a task that failed on the same work and contract is the same failure, whatever its cause says", () => {
    const task = { ...failed("the architect wrote one thing"), failedWork: "tree@contract" }
    for (let attempt = 0; attempt < MAX_RETRIES_PER_FAILURE; attempt += 1) {
      expect(retryRefusal(task)).toBeUndefined()
      recordRetry(task)
      task.failureReason = `and then another, attempt ${attempt}`
    }
    expect(retryRefusal(task)).toContain("already been retried")
    task.failedWork = "changed@contract"
    expect(retryRefusal(task)).toBeUndefined()
  })

  test("the task's retries across every repair are capped in total", () => {
    const history = Array.from({ length: MAX_TASK_RETRIES }, (_, index) => `other-${index}`)
    expect(retryRefusal(failed("a new failure", history))).toContain("used its")
  })

  test("a retry for a failure the host cannot fingerprint is not recorded", () => {
    const task: TaskCheckpoint = { stage: "failed" } as unknown as TaskCheckpoint
    recordRetry(task)
    expect(task.retryFailures).toBeUndefined()
  })
})

describe("a retry that gains a landed dependency", () => {
  /** The saved failed `bootstrap` task with a spent retry history, and the plan whose tasks depend on a landing its branch lacks. */
  async function spentBehindLanding() {
    const { root } = await fixture()
    const plan = await blockerBehindDependency(root, "landed.txt")
    const checkpoint = (await loadCheckpoint(root, SLUG)) as Checkpoint
    const tstate = checkpoint.tasks.bootstrap
    tstate.retryFailures = Array.from({ length: MAX_TASK_RETRIES }, (_, index) => `f-${index}`)
    return { root, task: plan.tasks[0], checkpoint, tstate }
  }

  test("a task whose branch lacks the landing can retry without spending history at the check", async () => {
    const { root, task, checkpoint, tstate } = await spentBehindLanding()
    expect(retryRefusal(tstate)).toContain("used its")
    expect(await resolveTaskRetryBudget(root, checkpoint, task)).toEqual({
      gained: ["prerequisite"],
    })
    expect(tstate.retryFailures).toHaveLength(MAX_TASK_RETRIES)
  })

  test("keeps the history of a task whose branch already carries every landed dependency", async () => {
    const { root, task, checkpoint, tstate } = await spentBehindLanding()
    await gitOk(tstate.worktree, ["merge", "-q", "--no-edit", checkpoint.planBranch])
    expect(await resolveTaskRetryBudget(root, checkpoint, task)).toEqual({
      gained: [],
      refusal: expect.stringContaining("used its"),
    })
    expect(tstate.retryFailures).toHaveLength(MAX_TASK_RETRIES)
    expect(retryRefusal(tstate)).toContain("used its")
  })

  test("keeps the history of a task with no saved branch", async () => {
    const { root, task, checkpoint, tstate } = await spentBehindLanding()
    tstate.branch = "makina/never-created"
    expect(await resolveTaskRetryBudget(root, checkpoint, task)).toEqual({
      gained: [],
      refusal: expect.stringContaining("used its"),
    })
    expect(tstate.retryFailures).toHaveLength(MAX_TASK_RETRIES)
  })
})
