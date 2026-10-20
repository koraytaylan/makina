import { join } from "node:path"
import { saveCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  type FactoryDeps,
  type LandingSerializer,
  runStopRequested,
  type TaskOutcome,
  type TaskPoolContext,
  type TaskPoolState,
} from "./factoryContext.ts"
import { noop } from "./noop.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { runTask } from "./taskRun.ts"
import type { Checkpoint, Plan, Task } from "./types.ts"

/** Retry failed tasks but refuse a checkpoint claiming completion absent from the committed packets. */
export function createTaskPool(plan: Plan, checkpoint: Checkpoint): TaskPoolState {
  const statuses = new Map(
    plan.tasks.map((task) => [task.id, task.status === "failed" ? "todo" : task.status]),
  )
  for (const task of plan.tasks) {
    if (checkpoint.tasks[task.id]?.stage === "done" && task.status !== "done") {
      throw new Error(`refused: task ${task.id} checkpoint says done but its plan record does not`)
    }
  }
  const runnable = plan.tasks.filter((task) => !task.gated)
  const skipped = plan.tasks.filter((task) => task.gated).map((task) => task.id)
  const queue = runnable.filter((task) => statuses.get(task.id) !== "done")
  return { statuses, runnable, skipped, failed: [], queue, active: 0, wakeups: [] }
}

/** Serialize only host-owned plan-branch mutations; role children have independent turns. */
export function createLandingScheduler(): LandingSerializer {
  let landChain: Promise<unknown> = Promise.resolve()
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = landChain.then(fn, fn)
    landChain = run.catch(noop)
    return run
  }
  return serialized
}

/** Bound worker count and await every worker's settlement before reporting aggregate failures. */
export async function runTaskWorkers(deps: FactoryDeps, context: TaskPoolContext): Promise<void> {
  const { config } = deps
  const workers = Array.from(
    { length: Math.min(config.concurrency, context.pool.queue.length) },
    () => runTaskWorker(deps, context),
  )
  const results = await Promise.allSettled(workers)
  const failures = results.filter((result) => result.status === "rejected")
  if (failures.length > 0) {
    context.checkpoint.phase = "failed"
    await saveCheckpoint(deps.root, context.checkpoint)
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      `factory workers failed: ${failures.map((failure) => errorMessage(failure.reason)).join("; ")}`,
    )
  }
}

/** Claim dependency-ready tasks until stop or exhaustion; already claimed work finishes safely. */
async function runTaskWorker(deps: FactoryDeps, context: TaskPoolContext): Promise<void> {
  const { pool, checkpoint, serialized } = context
  // A worker must recheck the stop flag before claiming each task.
  await repeatSequentially(async () => {
    if (await runStopRequested(deps)) return
    const task = pool.queue.find((candidate) => taskIsReady(candidate, pool.statuses))
    if (!task) {
      if (pool.active === 0) return
      await waitForTaskCompletion(pool)
      return REPEAT
    }
    pool.queue.splice(pool.queue.indexOf(task), 1)
    pool.active += 1
    await executePoolTask(deps, { pool, checkpoint, serialized, task })
    return REPEAT
  })
}

function waitForTaskCompletion(pool: TaskPoolState): Promise<void> {
  return new Promise((resolve) => pool.wakeups.push(resolve))
}

/** Always decrement active work and wake blocked workers, including after task execution throws. */
async function executePoolTask(
  deps: FactoryDeps,
  context: TaskPoolContext & { task: Task },
): Promise<void> {
  try {
    await executeQueuedTask(deps, context)
  } finally {
    context.pool.active -= 1
    for (const wake of context.pool.wakeups.splice(0)) wake()
  }
}

function taskIsReady(task: Task, statuses: Map<string, string>): boolean {
  const status = statuses.get(task.id)
  return (
    status !== "done" &&
    status !== "failed" &&
    task.dependsOn.every((dependency) => statuses.get(dependency) === "done")
  )
}

function taskOutcomeLabel(outcome: TaskOutcome): string {
  if (outcome.ok) return "landed"
  if (outcome.stopped) return outcome.detail
  return `failed: ${outcome.detail}`
}

async function executeQueuedTask(
  deps: FactoryDeps,
  context: TaskPoolContext & { task: Task },
): Promise<void> {
  const { log, plan } = deps
  const { pool, checkpoint, serialized, task } = context
  const retryTask =
    task.status === "failed" || checkpoint.tasks[task.id]?.stage === "failed"
      ? { ...task, status: "failed" as const }
      : task
  const outcome = await runTask(deps, {
    checkpoint,
    task: retryTask,
    statuses: pool.statuses,
    serialized,
  })
  if (!(outcome.ok || outcome.stopped)) {
    pool.failed.push(task.id)
  }
  const landedCount = pool.runnable.filter((item) => pool.statuses.get(item.id) === "done").length
  log(
    `factory ${plan.slug}: ${landedCount}/${pool.runnable.length} landed — ${task.id} ${taskOutcomeLabel(outcome)}`,
  )
}
