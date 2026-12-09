import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { acquireLock, LockHeldError, runLockIsLive } from "../src/checkpointLock.ts"
import type { Checkpoint, TaskCheckpoint } from "../src/checkpointTypes.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { pathPresent } from "../src/fsPath.ts"
import { failureFingerprint } from "../src/gateFingerprint.ts"
import {
  clearReplayedFailures,
  repairResumeBlockers,
  resumeBlockers,
} from "../src/repairBlockers.ts"
import { MAX_RETRIES_PER_FAILURE, MAX_TASK_RETRIES } from "../src/taskRetryHistory.ts"
import type { Plan } from "../src/types.ts"
import { removeFixtures } from "./execution.ts"
import { fixture, RECOVERY_TEST_TIMEOUT_MS, recoveryDirectories, SLUG } from "./recoverFixture.ts"

setDefaultTimeout(RECOVERY_TEST_TIMEOUT_MS)
afterEach(() => removeFixtures(recoveryDirectories.splice(0)))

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

/** A plan in which `waiting` depends on the unlanded `blocker` and every other task on nothing. */
const PLAN = {
  tasks: [
    { id: "done", dependsOn: [], status: "done" },
    { id: "fresh", dependsOn: [], status: "todo" },
    { id: "broken", dependsOn: [], status: "todo" },
    { id: "spent", dependsOn: [], status: "todo" },
    { id: "waiting", dependsOn: ["blocker"], status: "todo" },
    { id: "blocker", dependsOn: [], status: "todo" },
  ],
} as unknown as Plan

describe("the blockers a resume would stop on", () => {
  test("a repaired run with no refused retry and no spent amendment has none", () => {
    const checkpoint = checkpointOf({
      done: task({ stage: "done", amendmentAttempts: TASK_AMENDMENTS }),
      fresh: task({ stage: "develop" }),
    })
    expect(resumeBlockers(checkpoint, PLAN, TASK_AMENDMENTS)).toEqual([])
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
    expect(resumeBlockers(checkpoint, PLAN, TASK_AMENDMENTS)).toEqual([
      "broken: refused: the same failure has already been retried 2 times without a change to its cause; the task needs a changed plan, a changed input or a person's decision",
    ])
  })

  test("a failed task that waits for unlanded work is no blocker, whatever retries it has used", () => {
    const reason = "gate unit failed: assertion A"
    const waiting = task({
      stage: "failed",
      failureReason: reason,
      retryFailures: Array.from({ length: MAX_TASK_RETRIES }, () => failureFingerprint(reason)),
    })
    const checkpoint = checkpointOf({ waiting, blocker: task({ stage: "develop" }) })
    expect(resumeBlockers(checkpoint, PLAN, TASK_AMENDMENTS)).toEqual([])
    checkpoint.tasks.blocker.stage = "done"
    expect(resumeBlockers(checkpoint, PLAN, TASK_AMENDMENTS)).toEqual([
      `waiting: refused: the task has already used its ${MAX_TASK_RETRIES} retries across every repair; a further retry cannot change its outcome`,
    ])
  })

  test("a failed task that waits for unlanded work with a spent amendment budget is a blocker", () => {
    const checkpoint = checkpointOf({
      waiting: task({ stage: "failed", amendmentAttempts: TASK_AMENDMENTS }),
      blocker: task({ stage: "develop" }),
    })
    expect(resumeBlockers(checkpoint, PLAN, TASK_AMENDMENTS)).toEqual([
      "waiting: its plan-amendment budget is spent",
    ])
  })

  test("an unfinished task with a spent amendment budget is a blocker", () => {
    const checkpoint = checkpointOf({
      spent: task({ stage: "review", amendmentAttempts: TASK_AMENDMENTS }),
    })
    expect(resumeBlockers(checkpoint, PLAN, TASK_AMENDMENTS)).toEqual([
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

describe("the blockers of a repaired saved run", () => {
  test("are read and cleared under the run lock, and nothing is written while a live run holds it", async () => {
    const h = await fixture()
    Object.assign(h.checkpoint.tasks.b, {
      failureReason: "gate unit failed: assertion A",
      retryFailures: ["x", "x"],
    })
    await saveCheckpoint(h.root, h.checkpoint)
    const state = join(slugDir(h.root, SLUG), "state.json")
    const saved = await readFile(state, "utf8")
    const release = await acquireLock(h.root, SLUG)
    try {
      await expect(repairResumeBlockers(h.root, [SLUG], TASK_AMENDMENTS)).rejects.toBeInstanceOf(
        LockHeldError,
      )
    } finally {
      await release()
    }
    expect(await readFile(state, "utf8")).toBe(saved)
    expect(await repairResumeBlockers(h.root, [SLUG], TASK_AMENDMENTS)).toEqual([])
    expect((await loadCheckpoint(h.root, SLUG))?.tasks.b.retryFailures).toEqual([])
    expect(await runLockIsLive(h.root, SLUG)).toBe(false)
  })

  test("a plan without a saved run has none, and no lock or state directory is made for it", async () => {
    const h = await fixture()
    expect(await repairResumeBlockers(h.root, ["0009-unrun"], TASK_AMENDMENTS)).toEqual([])
    expect(await pathPresent(slugDir(h.root, "0009-unrun"))).toBe(false)
  })
})
