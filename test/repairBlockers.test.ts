import { describe, expect, test } from "bun:test"
import type { Checkpoint, TaskCheckpoint } from "../src/checkpointTypes.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { failureFingerprint } from "../src/gateFingerprint.ts"
import { clearReplayedFailures, resumeBlockers } from "../src/repairBlockers.ts"
import { MAX_RETRIES_PER_FAILURE } from "../src/taskRetryHistory.ts"
import type { Plan } from "../src/types.ts"

function task(fields: Partial<TaskCheckpoint>): TaskCheckpoint {
  return {
    stage: "develop",
    worktree: "/tmp/task",
    branch: "makina/0001/task",
    transientRetries: 0,
    gateAttempts: 0,
    reviewAttempts: 0,
    mergeAttempts: 0,
    ...fields,
  } as TaskCheckpoint
}

function checkpointOf(tasks: Record<string, TaskCheckpoint>): Checkpoint {
  return { tasks } as unknown as Checkpoint
}

/** The amendment escalations a task may spend by default. */
const TASK_AMENDMENTS = parseFactoryConfig("").taskAmendments

describe("the blockers a resume would stop on", () => {
  test("a repaired run with no refused retry and no spent amendment has none", () => {
    const checkpoint = checkpointOf({
      done: task({ stage: "done", amendmentAttempts: TASK_AMENDMENTS }),
      fresh: task({ stage: "develop" }),
    })
    expect(resumeBlockers(checkpoint, TASK_AMENDMENTS)).toEqual([])
  })

  test("a failed task whose retry is refused is a blocker", () => {
    const reason = "gate unit failed: assertion A"
    const fingerprint = failureFingerprint(reason)
    const checkpoint = checkpointOf({
      broken: task({
        stage: "failed",
        failureReason: reason,
        retryFailures: Array.from({ length: MAX_RETRIES_PER_FAILURE }, () => fingerprint),
      }),
    })
    expect(resumeBlockers(checkpoint, TASK_AMENDMENTS)).toEqual([
      "broken: refused: the same failure has already been retried 2 times without a change to its cause; the task needs a changed plan, a changed input or a person's decision",
    ])
  })

  test("an unfinished task with a spent amendment budget is a blocker", () => {
    const checkpoint = checkpointOf({
      spent: task({ stage: "review", amendmentAttempts: TASK_AMENDMENTS }),
    })
    expect(resumeBlockers(checkpoint, TASK_AMENDMENTS)).toEqual([
      "spent: its plan-amendment budget is spent",
    ])
  })
})

describe("the failures a verified repair fixed", () => {
  const plan = {
    tasks: [
      { id: "replayed", dependsOn: [], status: "todo" },
      { id: "deferred", dependsOn: ["blocker"], status: "todo" },
      { id: "blocker", dependsOn: [], status: "todo" },
    ],
  } as unknown as Plan

  test("a failed task whose original blocker replayed clean restarts; a deferred one keeps its history", () => {
    const checkpoint = checkpointOf({
      replayed: task({ stage: "failed", retryFailures: ["x", "x"] }),
      deferred: task({ stage: "failed", retryFailures: ["x", "x"] }),
      blocker: task({ stage: "develop" }),
    })
    expect(clearReplayedFailures(checkpoint, plan)).toBe(true)
    const { replayed, deferred } = checkpoint.tasks
    expect(replayed.retryFailures).toEqual([])
    expect(deferred.retryFailures).toEqual(["x", "x"])
  })

  test("a finished task keeps its history", () => {
    const checkpoint = checkpointOf({
      done: task({ stage: "done", retryFailures: ["x"] }),
    })
    expect(clearReplayedFailures(checkpoint, plan)).toBe(false)
    expect(checkpoint.tasks.done.retryFailures).toEqual(["x"])
  })
})
