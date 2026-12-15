import { expect, test } from "bun:test"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { decideConcurrency, type HostLoad } from "../src/hostLoad.ts"
import { createLoadScaler } from "../src/loadScaling.ts"
import { claimOutcome, createTaskPool } from "../src/taskPool.ts"
import type { Plan, Task } from "../src/types.ts"
import { taskFixture } from "./planFixture.ts"

/** The processors of the machine the samples describe. */
const PROCESSORS = 8
/** A load that leaves the machine idle. */
const IDLE_LOAD = 0.2
/** A load that keeps the machine busy beyond one load per processor. */
const BUSY_LOAD = 32
/** The most workers the pool may run at once. */
const MAX_WORKERS = 8
/** The workers a machine at half the bound may run at once. */
const HALVED_WORKERS = 4
/** The workers an idle machine gains from a bound of two. */
const GAINED_WORKERS = 4
/** The bound the pool starts at. */
const CONFIGURED_WORKERS = 8
/** The bound a busy machine halves the configured one to. */
const BUSY_BOUND = 4
/** The bound an idle machine gains from the halved one. */
const GAINED_BOUND = 6
/** The interval after which the machine is sampled again. */
const SAMPLE_INTERVAL_MS = 30_000
/** The bound a machine that cannot be read keeps. */
const UNREADABLE_WORKERS = 3

/** A machine with a given load and memory pressure. */
function machine(overrides: Partial<HostLoad> = {}): HostLoad {
  return {
    load1: IDLE_LOAD,
    load5: IDLE_LOAD,
    cpuCount: PROCESSORS,
    memoryAvailable: 0.8,
    swapUsed: 0,
    ...overrides,
  }
}

function task(id: string, dependsOn: string[] = []): Task {
  return taskFixture({
    file: `0101-${id}`,
    id,
    title: id,
    dependsOn,
    gated: false,
    status: "todo",
    doneWhen: "the task is done",
  })
}

function pool(tasks: Task[]) {
  const plan = { slug: "0001-load", tasks } as unknown as Plan
  const checkpoint = { tasks: {} } as unknown as Checkpoint
  return createTaskPool(plan, checkpoint)
}

test("a machine busy beyond one load per processor halves the bound", () => {
  const busy = machine({ load1: BUSY_LOAD, load5: BUSY_LOAD })
  expect(decideConcurrency(MAX_WORKERS, busy, { min: 1, max: MAX_WORKERS })).toBe(HALVED_WORKERS)
})

test("a machine short of memory halves the bound, and one with a full swap does too", () => {
  expect(
    decideConcurrency(MAX_WORKERS, machine({ memoryAvailable: 0.05 }), {
      min: 1,
      max: MAX_WORKERS,
    }),
  ).toBe(HALVED_WORKERS)
  expect(
    decideConcurrency(MAX_WORKERS, machine({ swapUsed: 0.9 }), { min: 1, max: MAX_WORKERS }),
  ).toBe(HALVED_WORKERS)
})

test("the bound never falls below the least it must run", () => {
  const busy = machine({ load1: BUSY_LOAD * 2 })
  expect(decideConcurrency(1, busy, { min: 1, max: MAX_WORKERS })).toBe(1)
})

test("an idle machine gains workers, never beyond the most it may run", () => {
  expect(decideConcurrency(2, machine(), { min: 1, max: MAX_WORKERS })).toBe(GAINED_WORKERS)
  expect(decideConcurrency(MAX_WORKERS, machine(), { min: 1, max: MAX_WORKERS })).toBe(MAX_WORKERS)
})

test("a machine that reads as neither keeps the bound it had", () => {
  const middling = machine({ load1: PROCESSORS, load5: PROCESSORS })
  expect(decideConcurrency(HALVED_WORKERS, middling, { min: 1, max: MAX_WORKERS })).toBe(
    HALVED_WORKERS,
  )
})

test("the scaler follows the machine's load and reports every change", () => {
  const lines: string[] = []
  let load = machine({ load1: BUSY_LOAD })
  let clock = 0
  const scaler = createLoadScaler(
    { concurrency: CONFIGURED_WORKERS },
    (message) => lines.push(message),
    () => load,
    () => clock,
  )
  expect(scaler.target()).toBe(BUSY_BOUND)
  expect(scaler.allows(BUSY_BOUND - 1)).toBe(true)
  expect(scaler.allows(BUSY_BOUND)).toBe(false)
  load = machine()
  clock += SAMPLE_INTERVAL_MS
  expect(scaler.target()).toBe(GAINED_BOUND)
  expect(lines).toEqual([
    "machine load: task concurrency 8 -> 4",
    "machine load: task concurrency 4 -> 6",
  ])
})

test("a machine that cannot be read keeps the configured bound", () => {
  const scaler = createLoadScaler(
    { concurrency: UNREADABLE_WORKERS },
    () => undefined,
    () => undefined,
    () => 0,
  )
  expect(scaler.target()).toBe(UNREADABLE_WORKERS)
})

test("the pool claims a ready task while the bound allows another", () => {
  const state = pool([task("ready")])
  const scaler = createLoadScaler(
    { concurrency: 2 },
    () => undefined,
    () => machine(),
    () => 0,
  )
  const outcome = claimOutcome(state, scaler)
  expect(outcome.kind).toBe("claim")
  if (outcome.kind !== "claim") {
    throw new Error(`expected a claim, got ${outcome.kind}`)
  }
  expect(outcome.task.id).toBe("ready")
})

test("the pool waits while the machine's load keeps it at its bound", () => {
  const state = pool([task("ready")])
  const scaler = createLoadScaler(
    { concurrency: 1 },
    () => undefined,
    () => machine(),
    () => 0,
  )
  state.active = 1
  expect(claimOutcome(state, scaler).kind).toBe("bound")
})

test("the pool waits for a task to finish when none is ready", () => {
  const state = pool([task("blocked", ["missing"])])
  const scaler = createLoadScaler(
    { concurrency: 2 },
    () => undefined,
    () => machine(),
    () => 0,
  )
  expect(claimOutcome(state, scaler).kind).toBe("idle")
})

test("claimOutcome resolves amended dependencies from contract.plan.tasks before claiming", () => {
  const original = task("blocked", ["missing"])
  const state = pool([original])
  const scaler = createLoadScaler(
    { concurrency: 2 },
    () => undefined,
    () => machine(),
    () => 0,
  )
  const amendedPlan = { tasks: [task("blocked", [])] }
  expect(claimOutcome(state, scaler, { plan: amendedPlan })).toEqual({
    kind: "claim",
    task: original,
  })
})
