import { afterEach, expect, test } from "bun:test"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import type { FactoryDeps, TaskPoolContext } from "../src/factoryTypes.ts"
import { runTaskWorkers } from "../src/taskPool.ts"
import { MAX_TASK_RETRIES } from "../src/taskRetryHistory.ts"
import { requestTaskRetry } from "../src/taskRetryRequest.ts"
import { initTestRepository, removeFixtures, scratchDirectories } from "./execution.ts"
import { taskFixture } from "./planFixture.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("makina-task-pool-hold-")
const directories: string[] = []
afterEach(() => removeFixtures(directories.splice(0)))

const HOLD_GUARD_MS = 5000

test("a load bound that holds queued tasks back is announced once, then the queue drains", async () => {
  const queued = taskFixture({ id: "held-task" })
  const pool = {
    statuses: new Map([[queued.id, "todo"]]),
    runnable: [queued],
    skipped: [],
    failed: [],
    queue: [queued],
    active: 0,
    workers: 0,
    wakeups: [],
  } as unknown as TaskPoolContext["pool"]
  const holds: [number, number][] = []
  pool.onHold = (queuedCount, active) => {
    holds.push([queuedCount, active])
    // Drain the queue once the hold is seen, so the worker finds nothing left and leaves.
    pool.queue.length = 0
  }
  const deps = {
    root: "/nonexistent-makina-root",
    plan: { slug: "hold-plan", tasks: [queued] },
    config: { concurrency: 1 },
    [INVOKING_SESSION_ID_KEY]: "chat-session",
    api: { notify: () => undefined },
    log: () => undefined,
  } as unknown as FactoryDeps
  const context = {
    pool,
    checkpoint: { tasks: {} },
    serialized: (fn: () => Promise<unknown>) => fn(),
    contract: { plan: deps.plan },
    scaler: { allows: () => false, target: () => 1, holdNote: () => "low memory" },
  } as unknown as TaskPoolContext
  await within(runTaskWorkers(deps, context), "the held queue drains", HOLD_GUARD_MS)
  expect(holds).toEqual([[1, 0]])
  expect(pool.holding).toBe("low memory")
})

test("a live retry whose retry budget is spent refuses before queuing or changing task status", async () => {
  const root = await scratch()
  directories.push(root)
  await initTestRepository(root)
  const failed = taskFixture({ id: "exhausted-task", status: "failed" })
  const waiting = taskFixture({ id: "waiting-task" })
  const pool = {
    statuses: new Map([
      [failed.id, "failed"],
      [waiting.id, "todo"],
    ]),
    runnable: [failed, waiting],
    skipped: [],
    failed: [failed.id],
    queue: [waiting],
    active: 0,
    workers: 0,
    wakeups: [],
  } as unknown as TaskPoolContext["pool"]
  let retryOutcome: unknown
  pool.onHold = async () => {
    retryOutcome = await requestTaskRetry(root, "retry-plan", failed.id)
    pool.queue.length = 0
  }
  const stages: string[] = []
  const deps = {
    root,
    plan: { slug: "retry-plan", tasks: [failed, waiting] },
    config: { concurrency: 1 },
    [INVOKING_SESSION_ID_KEY]: "chat-session",
    api: { notify: () => undefined },
    onTaskStage: (event: { task?: string; stage?: string }) => {
      if (event.task === failed.id && event.stage !== undefined) {
        stages.push(event.stage)
      }
    },
    log: () => undefined,
  } as unknown as FactoryDeps
  const context = {
    pool,
    checkpoint: {
      planBranch: "main",
      tasks: {
        [failed.id]: {
          stage: "failed",
          failureReason: "still broken",
          retryFailures: Array.from({ length: MAX_TASK_RETRIES }, () => "fp"),
        },
      },
    },
    serialized: (fn: () => Promise<unknown>) => fn(),
    contract: { plan: deps.plan },
    scaler: { allows: () => false, target: () => 1, holdNote: () => "low memory" },
  } as unknown as TaskPoolContext
  await within(runTaskWorkers(deps, context), "live retry exhaustion", HOLD_GUARD_MS)
  expect(retryOutcome).toMatchObject({ kind: "refused" })
  expect(pool.statuses.get(failed.id)).toBe("failed")
  expect(pool.failed).toEqual([failed.id])
  expect(stages).toEqual([])
})

test("a queued failed task whose retry budget is spent restores failed status and stage", async () => {
  const root = await scratch()
  directories.push(root)
  await initTestRepository(root)
  const failed = taskFixture({ id: "exhausted-queued", status: "failed" })
  const pool = {
    statuses: new Map([[failed.id, "todo"]]),
    runnable: [failed],
    skipped: [],
    failed: [],
    queue: [failed],
    active: 0,
    workers: 0,
    wakeups: [],
  } as unknown as TaskPoolContext["pool"]
  const stages: string[] = []
  const deps = {
    root,
    plan: { slug: "retry-plan", tasks: [failed] },
    config: { concurrency: 1 },
    [INVOKING_SESSION_ID_KEY]: "chat-session",
    api: { notify: () => undefined },
    onTaskStage: (event: { task?: string; stage?: string }) => {
      if (event.task === failed.id && event.stage !== undefined) {
        stages.push(event.stage)
      }
    },
    log: () => undefined,
  } as unknown as FactoryDeps
  const context = {
    pool,
    checkpoint: {
      planBranch: "main",
      tasks: {
        [failed.id]: {
          stage: "failed",
          failureReason: "still broken",
          retryFailures: Array.from({ length: MAX_TASK_RETRIES }, () => "fp"),
        },
      },
    },
    serialized: (fn: () => Promise<unknown>) => fn(),
    contract: { plan: deps.plan },
    scaler: { allows: () => true, target: () => 1, holdNote: () => "low memory" },
  } as unknown as TaskPoolContext
  await within(runTaskWorkers(deps, context), "queued retry exhaustion", HOLD_GUARD_MS)
  expect(pool.statuses.get(failed.id)).toBe("failed")
  expect(pool.failed).toEqual([failed.id])
  expect(stages).toEqual(["queued", "failed"])
})
