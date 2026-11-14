import { describe, expect, test } from "bun:test"
import type { Checkpoint, TaskCheckpoint } from "../src/checkpointTypes.ts"
import { failureFingerprint } from "../src/gateFingerprint.ts"
import { clearReplayedFailures, resumeBlockers } from "../src/repairBlockers.ts"
import { MAX_RETRIES_PER_FAILURE } from "../src/taskRetryHistory.ts"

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

describe("the blockers a resume would stop on", () => {
  test("a repaired run with no refused retry and no spent amendment has none", () => {
    const checkpoint = checkpointOf({
      done: task({ stage: "done", amendmentAttempts: 1 }),
      fresh: task({ stage: "develop" }),
    })
    expect(resumeBlockers(checkpoint)).toEqual([])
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
    expect(resumeBlockers(checkpoint)).toEqual([
      "broken: refused: the same failure has already been retried 2 times without a change to its cause; the task needs a changed plan, a changed input or a person's decision",
    ])
  })

  test("an unfinished task with a spent amendment budget is a blocker", () => {
    const checkpoint = checkpointOf({ spent: task({ stage: "review", amendmentAttempts: 1 }) })
    expect(resumeBlockers(checkpoint)).toEqual(["spent: its plan-amendment budget is spent"])
  })
})

describe("the failures a verified repair fixed", () => {
  test("a failed task's retry history restarts; a finished task's does not", () => {
    const checkpoint = checkpointOf({
      failed: task({ stage: "failed", retryFailures: ["x", "x"] }),
      done: task({ stage: "done", retryFailures: ["x"] }),
    })
    expect(clearReplayedFailures(checkpoint)).toBe(true)
    const { failed, done } = checkpoint.tasks
    expect(failed.retryFailures).toEqual([])
    expect(done.retryFailures).toEqual(["x"])
  })

  test("nothing changes when no failed task has history", () => {
    expect(clearReplayedFailures(checkpointOf({ a: task({ stage: "review" }) }))).toBe(false)
  })
})
