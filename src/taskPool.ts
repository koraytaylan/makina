import type { Checkpoint } from "./checkpointTypes.ts"
import { settleAll } from "./dispose.ts"
import { runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, TaskOutcome, TaskPoolContext, TaskPoolState } from "./factoryTypes.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { runTask } from "./taskRun.ts"
import { reportTaskStage } from "./taskStages.ts"
import type { Plan, Task, TaskStatus } from "./types.ts"

/** Retry failed tasks but refuse a checkpoint claiming completion absent from the committed packets. */
function createTaskPool(plan: Plan, checkpoint: Checkpoint): TaskPoolState {
  const statuses = new Map(
    plan.tasks.map((task) => {
      let choice: "todo" | "in_progress" | "in_review" | "done"
      if (task.status === "failed") {
        choice = "todo"
      } else {
        choice = task.status
      }
      return [task.id, choice]
    }),
  )
  for (const task of plan.tasks) {
    if (checkpoint.tasks[task.id]?.stage === "done" && task.status !== "done") {
      throw new Error(`refused: task ${task.id} checkpoint says done but its plan record does not`)
    }
  }
  const runnable = runnableTasks(plan)
  const skipped = plan.tasks.filter((task) => task.gated).map((task) => task.id)
  const queue = runnable.filter((task) => statuses.get(task.id) !== "done")
  return { statuses, runnable, skipped, failed: [], queue, active: 0, wakeups: [] }
}

/** The plan's tasks the factory runs: every task that is not gated. */
function runnableTasks(plan: Pick<Plan, "tasks">): Task[] {
  return plan.tasks.filter((task) => !task.gated)
}

/** How many of the `runnable` tasks have landed, by the caller's notion of done. */
function landedCount(runnable: readonly Task[], isDone: (task: Task) => boolean): number {
  return runnable.filter(isDone).length
}

/**
 * Bound worker count and await every worker's settlement before reporting
 * aggregate failures. The caller persists the failed (or stopped) phase with
 * its actual cause, so no causeless failed checkpoint is ever published here.
 */
async function runTaskWorkers(deps: FactoryDeps, context: TaskPoolContext): Promise<void> {
  const { config } = deps
  for (const task of context.pool.queue) {
    reportTaskStage(deps, task.id, "queued")
  }
  const workers = Array.from(
    { length: Math.min(config.concurrency, context.pool.queue.length) },
    () => runTaskWorker(deps, context),
  )
  await settleAll(workers, "factory workers failed")
}

/** Claim dependency-ready tasks until stop or exhaustion; already claimed work finishes safely. */
async function runTaskWorker(deps: FactoryDeps, context: TaskPoolContext): Promise<void> {
  const { pool, checkpoint, serialized, contract } = context
  // A worker must recheck the stop flag before claiming each task.
  await repeatSequentially(async () => {
    if (await runStopRequested(deps)) {
      return
    }
    const task = pool.queue.find((candidate) => taskIsReady(candidate, pool.statuses))
    if (!task) {
      if (pool.active === 0) {
        return
      }
      await waitForTaskCompletion(pool)
      return REPEAT
    }
    pool.queue.splice(pool.queue.indexOf(task), 1)
    pool.active += 1
    await executePoolTask(deps, { pool, checkpoint, serialized, contract, task })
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
    for (const wake of context.pool.wakeups.splice(0)) {
      wake()
    }
  }
}

function taskIsReady(task: Task, statuses: Map<string, TaskStatus>): boolean {
  const status = statuses.get(task.id)
  return (
    status !== "done" &&
    status !== "failed" &&
    task.dependsOn.every((dependency) => statuses.get(dependency) === "done")
  )
}

function taskOutcomeLabel(outcome: TaskOutcome): string {
  if (outcome.ok) {
    return "landed"
  }
  if (outcome.stopped) {
    return outcome.detail
  }
  return `failed: ${outcome.detail}`
}

async function executeQueuedTask(
  deps: FactoryDeps,
  context: TaskPoolContext & { task: Task },
): Promise<void> {
  const { log } = deps
  const { pool, checkpoint, serialized, contract, task } = context
  // A task claimed after another task's plan amendment runs under the amended contract.
  const { plan } = contract
  const current = plan.tasks.find((candidate) => candidate.id === task.id) ?? task
  let status: "done" | "failed" | "todo" | "in_progress" | "in_review"
  if (task.status === "failed" || checkpoint.tasks[task.id]?.stage === "failed") {
    status = "failed" as const
  } else {
    ;({ status } = task)
  }
  const outcome = await runTask(
    { ...deps, plan },
    {
      checkpoint,
      task: { ...current, status },
      statuses: pool.statuses,
      serialized,
      contract,
    },
  )
  if (!(outcome.ok || outcome.stopped)) {
    pool.failed.push(task.id)
  }
  const landed = landedCount(pool.runnable, (item) => pool.statuses.get(item.id) === "done")
  log(`${landed}/${pool.runnable.length} landed — ${task.id} ${taskOutcomeLabel(outcome)}`)
}

export { createTaskPool, landedCount, runnableTasks, runTaskWorkers }
