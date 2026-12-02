import { expect, test } from "bun:test"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import type { FactoryDeps, TaskPoolContext } from "../src/factoryTypes.ts"
import { runTaskWorkers } from "../src/taskPool.ts"
import { taskFixture } from "./planFixture.ts"
import { within } from "./timing.ts"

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
    scaler: { allows: () => false, target: () => 1 },
  } as unknown as TaskPoolContext
  await within(runTaskWorkers(deps, context), "the held queue drains", HOLD_GUARD_MS)
  expect(holds).toEqual([[1, 0]])
  expect(pool.holding).toBe(true)
})
