import { expect, test } from "bun:test"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import {
  decideConcurrency,
  type HostLoad,
  SWAP_MEMORY_FLOOR,
  SWAP_MEMORY_RECOVERY,
} from "../src/hostLoad.ts"
import { createLoadScaler } from "../src/loadScaling.ts"
import { nowView } from "../src/nowView.ts"
import { claimOutcome, createTaskPool } from "../src/taskPool.ts"
import type { Plan, Task } from "../src/types.ts"
import {
  inputs,
  NOW,
  only,
  run,
  saved,
  section,
  stage,
  plan as viewPlan,
  task as viewTask,
} from "./nowViewFixture.ts"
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

test("a machine above the busy threshold per processor halves the bound", () => {
  const busy = machine({ load1: BUSY_LOAD, load5: BUSY_LOAD })
  expect(decideConcurrency(MAX_WORKERS, busy, { min: 1, max: MAX_WORKERS })).toBe(HALVED_WORKERS)
})

test("low memory halves the bound and high swap raises the memory threshold", () => {
  expect(
    decideConcurrency(MAX_WORKERS, machine({ memoryAvailable: 0.05 }), {
      min: 1,
      max: MAX_WORKERS,
    }),
  ).toBe(HALVED_WORKERS)
  expect(
    decideConcurrency(MAX_WORKERS, machine({ swapUsed: 0.9, memoryAvailable: 0.15 }), {
      min: 1,
      max: MAX_WORKERS,
    }),
  ).toBe(HALVED_WORKERS)
})

test("occupied swap alone cannot throttle an idle machine with available memory", () => {
  const sample = machine({ memoryAvailable: 0.38, swapUsed: 0.91 })
  let clock = 0
  const scaler = createLoadScaler(
    { concurrency: MAX_WORKERS },
    () => undefined,
    () => sample,
    () => clock,
  )
  expect(scaler.target()).toBe(MAX_WORKERS)
  clock += SAMPLE_INTERVAL_MS
  expect(scaler.target()).toBe(MAX_WORKERS)
  clock += SAMPLE_INTERVAL_MS
  expect(scaler.target()).toBe(MAX_WORKERS)
})

test("after swap pressure, capacity holds until memory has recovered, then rises gradually", () => {
  let clock = 0
  const sample = machine({ memoryAvailable: 0.19, swapUsed: 0.8 })
  const lines: string[] = []
  const scaler = createLoadScaler(
    { concurrency: MAX_WORKERS },
    (line) => lines.push(line),
    () => sample,
    () => clock,
  )
  expect(scaler.target()).toBe(HALVED_WORKERS)
  expect(lines[0]).toContain("19% memory available, 80% swap used")
  sample.memoryAvailable = SWAP_MEMORY_FLOOR
  clock += SAMPLE_INTERVAL_MS
  expect(scaler.target()).toBe(HALVED_WORKERS)
  expect(scaler.holdNote()).toContain("waiting for memory to recover")
  sample.memoryAvailable = SWAP_MEMORY_RECOVERY
  clock += SAMPLE_INTERVAL_MS
  expect(scaler.target()).toBe(GAINED_BOUND)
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
  expect(scaler.holdNote()).toBe("task limit 4 of 8 · high CPU load")
  expect(scaler.allows(BUSY_BOUND - 1)).toBe(true)
  expect(scaler.allows(BUSY_BOUND)).toBe(false)
  load = machine({ load1: 2, load5: PROCESSORS })
  clock += SAMPLE_INTERVAL_MS
  expect(scaler.target()).toBe(BUSY_BOUND)
  load = machine({ load1: 2, load5: 2 })
  clock += SAMPLE_INTERVAL_MS
  expect(scaler.target()).toBe(GAINED_BOUND)
  expect(scaler.holdNote()).toBe("task limit 6 of 8 · recovering capacity")
  expect(lines).toEqual([
    "machine load: task concurrency 8 -> 4 (80% memory available, 0% swap used, load 32 on 8 processors)",
    "machine load: task concurrency 4 -> 6 (80% memory available, 0% swap used, load 2 on 8 processors)",
  ])
})

test("queue notices distinguish memory, swap and unreadable load", () => {
  const note = (load?: HostLoad) => {
    const scaler = createLoadScaler(
      { concurrency: CONFIGURED_WORKERS },
      () => undefined,
      () => load,
    )
    scaler.target()
    return scaler.holdNote()
  }
  expect(note(machine({ memoryAvailable: 0 }))).toBe("task limit 4 of 8 · low memory")
  expect(note(machine({ swapUsed: 1, memoryAvailable: 0.15 }))).toBe(
    "task limit 4 of 8 · high swap use",
  )
  expect(note()).toBe("task limit 8 of 8 · load unavailable")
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

test("the next runnable task shows the active load limit and why it is waiting", () => {
  const slug = "0001-a"
  const note = "task limit 2 of 8 · low memory"
  const view = nowView(
    inputs({
      plans: [
        viewPlan(slug, {
          execution: "running",
          checkpoint: saved(slug, { phase: "running" }),
          tasks: [viewTask("t1"), viewTask("t2", { dependsOn: ["t1"] })],
        }),
      ],
      runs: [run(slug, { t1: stage("queued", { note }), t2: stage("queued", { note }) })],
    }),
    NOW,
  )
  const waiting = section(only(view), "up-next")
  expect(waiting?.kind === "rows" && waiting.rows[0]?.note).toBe(note)
  expect(waiting?.kind === "rows" && waiting.rows[1]?.note).not.toBe(note)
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

test("workers share one task lookup until an amendment replaces the contract", () => {
  const second = task("second", ["missing"])
  const tasks = [task("first", ["missing"]), second]
  const state = pool(tasks)
  const scaler = createLoadScaler(
    { concurrency: 2 },
    () => undefined,
    () => machine(),
  )
  let reads = 0
  const contract = {
    plan: {
      tasks: tasks.map((item) => ({
        ...item,
        get id() {
          reads += 1
          return item.id
        },
      })),
    },
  }
  expect(claimOutcome(state, scaler, contract).kind).toBe("idle")
  const initial = reads
  expect(claimOutcome(state, scaler, contract).kind).toBe("idle")
  expect(reads - initial).toBeLessThanOrEqual(tasks.length)
  contract.plan = { tasks: [task("first", []), second] }
  expect(claimOutcome(state, scaler, contract)).toEqual({ kind: "claim", task: tasks[0] })
})
