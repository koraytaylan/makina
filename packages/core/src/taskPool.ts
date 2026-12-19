import type { Checkpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { isStopFallout, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, TaskOutcome, TaskPoolContext, TaskPoolState } from "./factoryTypes.ts"
import { type LiveTaskRetryOutcome, registerLiveTaskRetry } from "./liveTaskRetry.ts"
import type { ConcurrencyScaler } from "./loadScaling.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { recordActivityWarning } from "./sessionActivity.ts"
import { leftCheckoutRetryRefusal } from "./taskCheckoutLeft.ts"
import { resolveTaskRetryBudget, retryRepairStep } from "./taskRetryHistory.ts"
import { runTask } from "./taskRun.ts"
import { reportTaskStage } from "./taskStages.ts"
import type { Plan, Task, TaskStatus } from "./types.ts"
import { workerMilestones } from "./workerMilestones.ts"

type ClaimedTask = TaskPoolContext & { task: Task }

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
  return {
    statuses,
    runnable,
    skipped,
    failed: [],
    queue,
    active: 0,
    workers: 0,
    wakeups: [],
  }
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
 * A judged failure leaves independent tasks runnable. A thrown worker fault closes the pool,
 * interrupts its siblings and propagates unchanged once they drain. The run's own signal stays
 * independent so the factory records the fault unless a stop was also requested.
 */
async function runTaskWorkers(deps: FactoryDeps, context: TaskPoolContext): Promise<void> {
  const { config } = deps
  const { pool } = context
  for (const task of pool.queue) {
    reportTaskStage(deps, task.id, "queued")
  }
  pool.workers = Math.min(config.concurrency, pool.queue.length)
  const siblings = new AbortController()
  const signal = (deps.signal && AbortSignal.any([deps.signal, siblings.signal])) || siblings.signal
  const workerDeps = { ...deps, signal }
  let failure: { error: unknown } | undefined
  const fail = (error: unknown): void => {
    if (!failure) {
      failure = { error }
      siblings.abort(new Error(`a task worker failed: ${errorMessage(error)}`, { cause: error }))
      wakeWorkers(pool)
    } else if (!isStopFallout(error, signal)) {
      deps.log(`another task worker failed while draining: ${errorMessage(error)}`)
    }
  }
  const unregister = await registerLiveTaskRetry(deps.root, deps.plan.slug, (taskId) =>
    retryFailedTask(workerDeps, context, taskId),
  )
  try {
    await using notices = workerMilestones(signal, (warning) =>
      recordActivityWarning(deps.api, deps.invokingSessionID, warning),
    )
    const workers = Array.from({ length: pool.workers }, () =>
      runTaskWorker(workerDeps, context, notices.during, fail),
    )
    await Promise.all(workers)
    if (failure) {
      throw failure.error
    }
  } finally {
    unregister()
  }
}

/**
 * Take a task that failed in this run back into the queue, as a resume would retry it: the task
 * claims afresh with fresh budgets, since its checkpoint stage is failed. A retry is refused once no
 * worker claims tasks or a stop is requested, as nothing would run it then; the worker that ran the
 * task is still claiming when the task joins the failed list, so a failure can always be retried.
 * A failed task whose checkout the host left as found is not queued until that checkout is proven
 * returned: its retry is answered with the refusal and the run stays as it was.
 */
async function retryFailedTask(
  deps: FactoryDeps,
  context: TaskPoolContext,
  taskId: string,
): Promise<LiveTaskRetryOutcome> {
  const { pool, contract } = context
  if (await runStopRequested(deps)) {
    return "not-live"
  }
  // A task's plan amendment may have replaced the contract the retry runs under.
  const task = indexedTasks(pool, contract.plan.tasks).get(taskId)
  if (task === undefined || task.gated) {
    return "unknown-task"
  }
  if (pool.failed.includes(taskId)) {
    const budget = await resolveTaskRetryBudget(deps.root, context.checkpoint, task)
    let refused = budget.refusal
    if (refused === undefined) {
      refused = await leftCheckoutRetryRefusal(deps, context.checkpoint, taskId)
    } else {
      refused = `${refused}. ${retryRepairStep(deps.plan.slug)}`
    }
    if (refused !== undefined) {
      deps.log(`task ${taskId}: retry not queued: ${refused}`)
      return { refused }
    }
  }
  if ((await runStopRequested(deps)) || deps.signal?.aborted || pool.workers === 0) {
    return "not-live"
  }
  const failedAt = pool.failed.indexOf(taskId)
  if (failedAt < 0) {
    return "not-failed"
  }
  pool.failed.splice(failedAt, 1)
  pool.statuses.set(taskId, "todo")
  pool.queue.push(task)
  reportTaskStage(deps, taskId, "queued")
  deps.log(`task ${taskId}: retry requested; queued again with a fresh budget`)
  wakeWorkers(pool)
  return "retried"
}

function wakeWorkers(pool: TaskPoolState): void {
  for (const wake of pool.wakeups.splice(0)) {
    wake()
  }
}

/**
 * Claim dependency-ready tasks until stop or exhaustion; already claimed work finishes safely. A
 * worker leaves the pool's count in the same step that decides it is done, so a retry that finds a
 * worker counted is always claimed by one. A worker waits while the machine's load keeps the pool
 * below the bound it may run at.
 */
function runTaskWorker(
  deps: FactoryDeps,
  context: TaskPoolContext,
  during: ReturnType<typeof workerMilestones>["during"],
  fail: (error: unknown) => void,
): Promise<void> {
  const { pool, contract, scaler } = context
  return repeatSequentially(async () => {
    try {
      // Cancellation can arrive during the asynchronous stop-marker read.
      if ((await runStopRequested(deps)) || deps.signal?.aborted) {
        pool.workers -= 1
        return
      }
      const outcome = claimOutcome(pool, scaler, contract)
      if (outcome.kind === "idle") {
        if (pool.active === 0) {
          pool.workers -= 1
          return
        }
        await waitForTaskCompletion(pool)
        return REPEAT
      }
      if (outcome.kind === "bound") {
        await holdTask(deps, { ...context, task: outcome.task }, during)
        return REPEAT
      }
      pool.holding = undefined
      const { task } = outcome
      pool.queue.splice(pool.queue.indexOf(task), 1)
      pool.active += 1
      await executePoolTask(deps, { ...context, task }, during)
      wakeWorkers(pool)
      return REPEAT
    } catch (error) {
      pool.workers -= 1
      fail(error)
    }
  })
}

async function holdTask(
  deps: FactoryDeps,
  { pool, scaler, task }: ClaimedTask,
  during: ReturnType<typeof workerMilestones>["during"],
): Promise<void> {
  const note = scaler.holdNote()
  if (pool.holding !== note) {
    pool.holding = note
    reportTaskStage(deps, task.id, "queued", { note })
    await during(task.id, () => pool.onHold?.(pool.queue.length, pool.active, note))
  }
  if (!deps.signal?.aborted) {
    await waitForLoadWindow(pool)
  }
}

function waitForTaskCompletion(pool: TaskPoolState): Promise<void> {
  return new Promise((resolve) => pool.wakeups.push(resolve))
}

/** How long a worker waits before it reads the machine's load again. */
const LOAD_WINDOW_MS = 2000

/**
 * Wait until a task finishes or the load window is read again. The worker wakes
 * on the completion of any task, so a freed slot is taken at once, and on the
 * window itself, so a bound that rose is taken as soon as it is read.
 */
function waitForLoadWindow(pool: TaskPoolState): Promise<void> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const settle = (): void => {
      if (settled) {
        return
      }
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      const index = pool.wakeups.indexOf(settle)
      if (index >= 0) {
        pool.wakeups.splice(index, 1)
      }
      resolve()
    }
    timer = setTimeout(settle, LOAD_WINDOW_MS)
    pool.wakeups.push(settle)
  })
}

/** Release the slot even on a throw. Only the pool may wake waiters once it has closed claims. */
async function executePoolTask(
  deps: FactoryDeps,
  context: ClaimedTask,
  during: ReturnType<typeof workerMilestones>["during"],
): Promise<void> {
  try {
    if (await during(context.task.id, () => executeQueuedTask(deps, context))) {
      context.onLanded?.()
    }
  } finally {
    context.pool.active -= 1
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

function indexedTasks(pool: TaskPoolState, tasks: readonly Task[]): ReadonlyMap<string, Task> {
  if (pool.index?.tasks !== tasks) {
    pool.index = { tasks, byId: new Map(tasks.map((task) => [task.id, task])) }
  }
  return pool.index.byId
}

/** What a worker may do with the pool right now. */
type ClaimOutcome =
  /** A dependency-ready task the worker may claim. */
  | { kind: "claim"; task: Task }
  /** The machine's load keeps the pool at its bound, so the worker waits. */
  | { kind: "bound"; task: Task }
  /** No task is ready, so the worker waits for one to finish. */
  | { kind: "idle" }

/**
 * What a worker may claim right now: the first dependency-ready task, unless the
 * machine's load keeps the pool at its bound, in which case it waits.
 */
function claimOutcome(
  pool: TaskPoolState,
  scaler: ConcurrencyScaler,
  contract?: { readonly plan: { readonly tasks: readonly Task[] } },
): ClaimOutcome {
  const index = contract && indexedTasks(pool, contract.plan.tasks)
  const task = pool.queue.find((candidate) => {
    const resolved = index?.get(candidate.id) ?? candidate
    return taskIsReady(resolved, pool.statuses)
  })
  if (!task) {
    return { kind: "idle" }
  }
  if (!scaler.allows(pool.active)) {
    return { kind: "bound", task }
  }
  return { kind: "claim", task }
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

async function executeQueuedTask(deps: FactoryDeps, context: ClaimedTask): Promise<boolean> {
  const { log } = deps
  const { pool, checkpoint, serialized, contract, task } = context
  // A task claimed after another task's plan amendment runs under the amended contract.
  const { plan } = contract
  const current = indexedTasks(pool, plan.tasks).get(task.id) ?? task
  let status: "done" | "failed" | "todo" | "in_progress" | "in_review"
  if (task.status === "failed" || checkpoint.tasks[task.id]?.stage === "failed") {
    status = "failed" as const
  } else {
    ;({ status } = task)
  }
  if (status === "failed") {
    const { refusal, gained } = await resolveTaskRetryBudget(deps.root, checkpoint, current)
    if (refusal !== undefined) {
      log(`task ${current.id}: ${refusal}`)
      pool.statuses.set(task.id, "failed")
      reportTaskStage(deps, task.id, "failed")
      pool.failed.push(task.id)
      return false
    }
    if (gained.length > 0) {
      checkpoint.tasks[task.id].retryFailures = []
      log(`task ${task.id}: retry history restarted on landed ${gained.join(", ")}`)
    }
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
  return outcome.ok
}

export { claimOutcome, createTaskPool, landedCount, runnableTasks, runTaskWorkers }
