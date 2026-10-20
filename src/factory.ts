import { join } from "node:path"
import { clearAutoResumeMarker } from "./backgroundRun.ts"
import {
  acquireLock,
  clearStopRequest,
  LockHeldError,
  loadCheckpoint,
  runLockIsLive,
  saveCheckpoint,
  slugDir,
} from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  type FactoryDeps,
  IntegrationReviewStoppedError,
  type LandingSerializer,
  pathPresent,
  repairFactoryPlanRecord,
  runStopRequested,
  stopCause,
  type TaskOutcome,
  type TaskPoolContext,
  type TaskPoolState,
} from "./factoryContext.ts"
import {
  finalizeFactoryRun,
  lastIntegrationAction,
  migrateLocalSettings,
} from "./factoryFinalize.ts"
import { implementationReadiness } from "./feasibility.ts"
import { branchExists, gitOk, revParse, serializedWorktree } from "./git.ts"
import { ignoreRejection, noop } from "./noop.ts"
import { loadPlan } from "./plan.ts"
import { clearFactoryActivity } from "./progress.ts"
import { preserveIntegrationEdits } from "./recover.ts"
import { type StopMonitor, startStopMonitor } from "./runControl.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import {
  parseModelRef,
  roleMilestone,
  SessionInterruptedError,
  selectedSessionModel,
  takeActivityWarnings,
} from "./sessions.ts"
import { runTask } from "./taskRun.ts"
import type { Checkpoint, Plan, Task } from "./types.ts"

/** Either a refusal returned before admission or a started run whose promise settles with its report. */
export type FactoryStart =
  | { kind: "refused"; message: string }
  | { kind: "started"; outcome: Promise<string> }

/** Make the resolved role models and a shared-reviewer blind spot visible before work starts. */
function announceRoleModels(deps: FactoryDeps, roleDeps: FactoryDeps): void {
  const models = roleDeps.config.models
  const sharedReviewModel = Boolean(models.developer && models.developer === models.reviewer)
  ignoreRejection(
    roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Models: orchestrator ${roleDeps.orchestratorModel}; developer ${models.developer ?? "inherited"}; reviewer ${models.reviewer ?? "inherited"}; architect ${models.architect ?? "inherited"}.${sharedReviewModel ? " Developer and reviewer share one model; configure [models].reviewer for a stronger independent review on large plans." : ""}`,
      { stage: "preflight" },
    ),
  )
}

/** Announce preflight work and return any refusal before the run is admitted. */
function beginPreflight(deps: FactoryDeps): Promise<string | undefined> {
  ignoreRejection(
    roleMilestone(
      deps.api,
      deps.invokingSessionID,
      "Makina implementation: validating the plan, saved baseline, and approved execution witnesses before admission; this can take a few minutes.",
      { stage: "preflight" },
    ),
  )
  return preflightFactory(deps)
}

/**
 * Preflight, lock, and begin a run without waiting for task or integration work.
 * A live run lock refuses before the expensive witness preflight; a refusal is
 * returned synchronously so invalid input never starts hidden work. The started
 * outcome releases the lock when it settles and reports activity warnings, and
 * a failure between lock acquisition and admission releases the lock before
 * the error propagates.
 * @throws {LockHeldError} When the plan's run lock is live or contested.
 * @throws {Error} When model resolution or post-lock setup fails.
 */
export async function startFactory(deps: FactoryDeps): Promise<FactoryStart> {
  if (deps.signal?.aborted) {
    return {
      kind: "refused",
      message: "stopped safely before starting: implementation was interrupted",
    }
  }
  // Fast path only: acquireLock below remains the authoritative admission check.
  if (await runLockIsLive(deps.root, deps.plan.slug)) {
    throw new LockHeldError(
      `a makina run appears active for plan '${deps.plan.slug}'; if it crashed, remove ${join(slugDir(deps.root, deps.plan.slug), "run.lock")}`,
    )
  }
  const refusal = await beginPreflight(deps)
  if (refusal) {
    return { kind: "refused", message: refusal }
  }
  const roleDeps = await resolveRoleDependencies(deps)
  announceRoleModels(deps, roleDeps)
  const release = await acquireLock(deps.root, deps.plan.slug)
  let admitted: { monitor: StopMonitor; runDeps: FactoryDeps }
  try {
    admitted = await admitLockedRun(deps, roleDeps)
  } catch (error) {
    // Nothing owns the lock until the outcome exists; release it here so a
    // setup failure cannot leave a live-looking lock for this server's pid.
    await release().catch((releaseError: unknown) =>
      deps.log(
        `Factory ${deps.plan.slug}: lock release after failed admission failed: ${errorMessage(releaseError)}`,
      ),
    )
    throw error
  }
  const { monitor, runDeps } = admitted
  const outcome = (async () => {
    try {
      // A fresh run may move the base before its plan branch exists; a resumed
      // run must never add a base commit because saved landings pin that base.
      if (!(await loadCheckpoint(deps.root, deps.plan.slug))) {
        await migrateLocalSettings(deps.root)
      }
      const result = await runLockedFactory(runDeps)
      const warnings = takeActivityWarnings(deps.api, deps.invokingSessionID)
      return `${result}${warnings.length > 0 ? `\nActivity delivery warning(s): ${warnings.join("; ")}` : ""}`
    } catch (error) {
      const warnings = takeActivityWarnings(deps.api, deps.invokingSessionID)
      if (warnings.length > 0)
        throw new Error(
          `${errorMessage(error)}\nActivity delivery warning(s): ${warnings.join("; ")}`,
          { cause: error },
        )
      throw error
    } finally {
      monitor.dispose()
      await release()
    }
  })()
  return { kind: "started", outcome }
}

/** Clear stale run-control state, then start the stop monitor last so no setup step can orphan it. */
async function admitLockedRun(
  deps: FactoryDeps,
  roleDeps: FactoryDeps,
): Promise<{ monitor: StopMonitor; runDeps: FactoryDeps }> {
  await clearStopRequest(deps.root, deps.plan.slug)
  await clearFactoryActivity(deps.root, deps.plan.slug)
  clearAutoResumeMarker(deps.root, deps.plan.slug)
  const sessions = new Set<string>()
  const monitor = startStopMonitor({
    root: deps.root,
    slug: deps.plan.slug,
    api: deps.api,
    sessions,
    parentSignal: deps.signal,
    log: deps.log,
  })
  const runDeps: FactoryDeps = {
    ...roleDeps,
    signal: monitor.controller.signal,
    trackSession: (sessionId) => sessions.add(sessionId),
    untrackSession: (sessionId) => sessions.delete(sessionId),
  }
  return { monitor, runDeps }
}

/**
 * Execute or resume an approved plan through development, gates, review, and landing.
 * Requires a clean checkout on the configured base branch and completed plan dependencies.
 * The host owns commits, worktrees, and checkpoint writes; interrupted work is preserved.
 * Returns a human-readable outcome or preflight refusal and always releases an acquired lock.
 * @throws {Error} When lock acquisition or host lifecycle operations fail.
 */
export async function runFactory(deps: FactoryDeps): Promise<string> {
  const start = await startFactory(deps)
  return start.kind === "refused" ? start.message : start.outcome
}

/** Resolve all role models once; unset roles inherit a deliberate parent selection, never its work. */
async function resolveRoleDependencies(deps: FactoryDeps): Promise<FactoryDeps> {
  const roles = ["developer", "reviewer", "architect"] as const
  const models = { ...deps.config.models }
  const inherited = await selectedSessionModel(deps.api, deps.invokingSessionID)
  const orchestrator = models.orchestrator ?? inherited
  if (deps.modelExists && !(await deps.modelExists(parseModelRef(orchestrator), deps.root))) {
    throw new Error(
      `refused: orchestrator model ${orchestrator} is unavailable; select an available main-chat model or orchestrator override`,
    )
  }
  await Promise.all(
    roles.map(async (role) => {
      const model = models[role] ?? inherited
      const ref = parseModelRef(model)
      if (deps.modelExists && !(await deps.modelExists(ref, deps.root))) {
        throw new Error(
          `refused: ${role} model ${model} is unavailable; select an available main-chat model or role override`,
        )
      }
      models[role] = model
    }),
  )
  return { ...deps, orchestratorModel: orchestrator, config: { ...deps.config, models } }
}

/** Refuse unsafe inputs before dispatch; a missing state ignore rule is committed on the base branch. */
async function preflightFactory(deps: FactoryDeps): Promise<string | undefined> {
  const { root, plan, config, log } = deps
  const lookup = deps.modelExists
  try {
    return await implementationReadiness(root, plan, config, {
      log,
      signal: deps.signal,
      modelExists: lookup
        ? (model, directory) => lookup(parseModelRef(model), directory)
        : undefined,
    })
  } catch (error) {
    return `refused: ${errorMessage(error)}`
  }
}

/** Run under the caller's lock and persist the failed phase before propagating lifecycle errors. */
async function runLockedFactory(deps: FactoryDeps): Promise<string> {
  const { root, plan, config, log } = deps
  if (deps.signal?.aborted) return "stopped safely before starting: implementation was interrupted"
  const slug = plan.slug
  const previous = await loadCheckpoint(root, slug)
  if (previous?.phase === "landed") {
    return `nothing to run: plan ${slug} is already landed`
  }
  const preserved = await preserveIntegrationEdits(root, plan, config, log)
  if (preserved)
    log(
      `Preserved unaccepted interrupted integration edits at ${preserved}; fresh integration gates and independent review remain required`,
    )
  const planBranch = `plan/${slug}`
  const integrationWorktree = join(slugDir(root, slug), "wt", "plan")
  const checkpoint = await initializeCheckpoint(deps, planBranch, integrationWorktree)
  try {
    return await runActiveFactory(deps, checkpoint, planBranch, integrationWorktree)
  } catch (error) {
    if (await runStopRequested(deps)) {
      checkpoint.phase = "stopped"
      checkpoint.stopReason = `${stopCause(deps)}${concurrentFailure(error, deps.signal)}`
      await saveCheckpoint(root, checkpoint)
      return stoppedCheckpointReport(deps, checkpoint)
    }
    const cause = `${errorMessage(error)}${lastIntegrationAction(checkpoint)}`
    checkpoint.phase = "failed"
    checkpoint.failureReason = cause
    await saveCheckpoint(root, checkpoint)
    throw cause === errorMessage(error) ? error : new Error(cause, { cause: error })
  }
}

/**
 * Suffix naming a real failure that coincided with a stop, or nothing when the
 * error is the stop's own fallout: the run signal's reason, an abort, an
 * interrupted session turn or a stopped integration review anywhere in its
 * cause chain. The chain is walked with a visited set so a cycle terminates.
 */
function concurrentFailure(error: unknown, signal: AbortSignal | undefined): string {
  const seen = new Set<unknown>()
  for (let current = error; current !== undefined && current !== null; ) {
    if (seen.has(current)) break
    seen.add(current)
    if (
      (signal?.aborted && current === signal.reason) ||
      (current as { name?: unknown }).name === "AbortError" ||
      current instanceof SessionInterruptedError ||
      current instanceof IntegrationReviewStoppedError
    )
      return ""
    current = current instanceof Error ? current.cause : undefined
  }
  return `; concurrent failure: ${errorMessage(error)}`
}

/** Name the stop cause, landed tasks and last integration action after an interrupted run. */
function stoppedCheckpointReport(deps: FactoryDeps, checkpoint: Checkpoint): string {
  const runnable = deps.plan.tasks.filter((task) => !task.gated)
  const landed = runnable.filter((task) => checkpoint.tasks[task.id]?.stage === "done").length
  const progress = checkpoint.integration
  const attempted = progress
    ? `; ${progress.rounds} integration round(s) attempted${lastIntegrationAction(checkpoint)}`
    : ""
  return `stopped safely: ${landed}/${runnable.length} task(s) landed${attempted}; reason: ${checkpoint.stopReason}; the plan is not landed — the plan branch ${checkpoint.planBranch} is preserved; resume with /makina-implement ${deps.plan.slug}`
}

/** Reuse only matching run ownership and persist the new invoking session. */
async function initializeCheckpoint(
  deps: FactoryDeps,
  planBranch: string,
  integrationWorktree: string,
): Promise<Checkpoint> {
  const { root, plan, config, invokingSessionID } = deps
  const base = await revParse(root, config.baseBranch)
  const checkpoint: Checkpoint = (await loadCheckpoint(root, plan.slug)) ?? {
    slug: plan.slug,
    planDir: plan.relPath,
    baseBranch: config.baseBranch,
    base,
    phase: "registered",
    planBranch,
    integrationWorktree,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    invokingSessionID,
    tasks: {},
  }
  if (
    checkpoint.planDir !== plan.relPath ||
    checkpoint.baseBranch !== config.baseBranch ||
    checkpoint.planBranch !== planBranch ||
    checkpoint.integrationWorktree !== integrationWorktree
  ) {
    throw new Error("refused: checkpoint does not match this plan and factory configuration")
  }
  checkpoint.baseBranch = config.baseBranch
  checkpoint.planBranch = planBranch
  checkpoint.integrationWorktree = integrationWorktree
  checkpoint.invokingSessionID = invokingSessionID
  checkpoint.stopReason = undefined
  checkpoint.failureReason = undefined
  // A fresh invocation gets a fresh no-progress and session-recovery budget,
  // while cumulative rounds still count toward the integration ceiling.
  if (checkpoint.integration) {
    checkpoint.integration.stalled = 0
    checkpoint.integration.sessionRecoveries = 0
    checkpoint.integration.reviewRecoveries = 0
  }
  checkpoint.phase = "running"
  await saveCheckpoint(root, checkpoint)
  return checkpoint
}

async function runActiveFactory(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
  integrationWorktree: string,
): Promise<string> {
  const { plan } = deps
  await registerIntegrationWorktree(deps, planBranch, integrationWorktree, checkpoint.base)
  await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)
  const activePlan = await loadPlan(join(integrationWorktree, plan.relPath))
  activePlan.relPath = plan.relPath
  deps = { ...deps, plan: activePlan }
  const pool = createTaskPool(activePlan, checkpoint)
  const serialized = createLandingScheduler()
  await runTaskWorkers(deps, { pool, checkpoint, serialized })
  return finalizeFactoryRun(deps, {
    ...pool,
    checkpoint,
    serialized,
    planBranch,
    integrationWorktree,
  })
}

/** Reuse the plan checkout or branch on resume; create them from the base branch only if absent. */
async function registerIntegrationWorktree(
  deps: FactoryDeps,
  planBranch: string,
  integrationWorktree: string,
  base: string,
): Promise<void> {
  const { root, config, log } = deps
  if (await pathPresent(integrationWorktree)) {
    log(`resumed: integration worktree for ${planBranch} already attached`)
  } else if (await branchExists(root, planBranch)) {
    await serializedWorktree(() =>
      gitOk(root, ["worktree", "add", integrationWorktree, planBranch]),
    )
    log(`resumed: attached integration worktree to existing ${planBranch}`)
  } else {
    await serializedWorktree(() =>
      gitOk(root, ["worktree", "add", "-b", planBranch, integrationWorktree, config.baseBranch]),
    )
    log(`registered: ${planBranch} off ${config.baseBranch} at ${base.slice(0, 10)}`)
  }
}

/** Retry failed tasks but refuse a checkpoint claiming completion absent from the committed packets. */
function createTaskPool(plan: Plan, checkpoint: Checkpoint): TaskPoolState {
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
function createLandingScheduler(): LandingSerializer {
  let landChain: Promise<unknown> = Promise.resolve()
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = landChain.then(fn, fn)
    landChain = run.catch(noop)
    return run
  }
  return serialized
}

/** Bound worker count and await every worker's settlement before reporting aggregate failures. */
async function runTaskWorkers(deps: FactoryDeps, context: TaskPoolContext): Promise<void> {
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

export type { FactoryDeps } from "./factoryContext.ts"
