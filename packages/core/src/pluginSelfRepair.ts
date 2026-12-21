/** Supervision of a background run that repairs a failed run automatically and admits it again. */
import { join } from "node:path"
import {
  autoModeField,
  backgroundRunKey,
  backgroundRunResumeAttempts,
  SELF_REPAIR_REASON,
  writeAutoResumeMarker,
} from "./backgroundRun.ts"
import { loadCheckpoint } from "./checkpoint.ts"
import { acquireSelfRepairLock, LockHeldError, liveRunOrAdmission } from "./checkpointLock.ts"
import { requestStop, stopRequested, stopRequestReason } from "./checkpointStop.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { taskCompletionCounts } from "./dashboardRun.ts"
import { readPlanTasks } from "./dashboardTasks.ts"
import { errorMessage, shownCause } from "./errorMessage.ts"
import { MAX_ROLE_SUMMARY_CHARACTERS, printableExcerpt } from "./excerpt.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import { failureBlocker } from "./factoryStop.ts"
import { hostEnvironment } from "./hostEnvironment.ts"
import { journalFailure } from "./journal.ts"
import { secretValues, withoutSecrets } from "./journalRedaction.ts"
import { repairHold } from "./leftCheckouts.ts"
import type { Operation } from "./operation.ts"
import { admitBackgroundRun, runDependencies } from "./pluginAdmission.ts"
import type { RepairEnd, RunDependencies, RunSettlement, RunSupervision } from "./pluginContract.ts"
import { abortableDelay, type PluginLifetime, trackingInto } from "./pluginLifetime.ts"
import { repairStageReport, repairWaitTracker } from "./repairCard.ts"
import { startAutomaticRepairOperation } from "./repairOperation.ts"
import { parentAbortCause, startStopMonitor } from "./runControl.ts"
import {
  fatalRepairEnd,
  freshBudget,
  isFatalRunFault,
  type ResumedRun,
  refillOnProgress,
  repairUntilResumed,
  resumesDirectly,
  runBlockerFingerprint,
  type SelfRepairAdmission,
  type SelfRepairBudget,
} from "./selfRepair.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { notifier } from "./sessionActivity.ts"

/** Await one run's outcome, reading its reload attempts as it settles. */
function settleRun(deps: RunDependencies, outcome: Promise<string>): Promise<RunSettlement> {
  const key = backgroundRunKey(deps.root, deps.plan.slug)
  const attempts = (): number | undefined => backgroundRunResumeAttempts(key, outcome)
  return outcome.then(
    (text) => ({ text, attempts: attempts() }),
    (error: unknown) => ({ error, attempts: attempts() }),
  )
}

/**
 * Await the run and, whenever it settles failed, repair it automatically and
 * admit it again, until a run settles any other way or a stop, unload or fatal
 * host fault ends the repair; resolves with the settlement to report.
 */
function superviseRun(
  deps: RunDependencies,
  outcome: Promise<string>,
  supervision: RunSupervision,
  priorAttempts: number,
): Promise<RunSettlement> {
  let current = outcome
  const budget = supervision.repairBudget ?? freshBudget()
  // A resumed repair's first report replays a failure this budget already counted.
  let replay =
    supervision.repairBudget !== undefined && supervision.onRepairLockAcquired !== undefined
  // A run resumed directly after a role delivery failure is repaired if it fails that way again.
  let resumedDirectly = false
  return repeatSequentially(async (): Promise<RunSettlement | typeof REPEAT> => {
    const settlement = await settleRun(deps, current)
    const cause = await selfRepairCause(deps, settlement)
    if (cause === undefined) {
      return settlement
    }
    if (!replay) {
      const failed = await loadCheckpoint(deps.root, deps.plan.slug).catch(() => undefined)
      refillOnProgress(
        budget,
        await unfinishedTasks(deps.root, failed),
        runBlockerFingerprint(failed, cause),
      )
    }
    replay = false
    const resumeFirst = "error" in settlement && resumesDirectly(settlement.error, resumedDirectly)
    const repaired = await repairFailedRun(deps, cause, supervision, {
      prior: priorAttempts,
      resumeFirst,
      budget,
    })
    if ("kind" in repaired) {
      return { ...settlement, repair: repaired }
    }
    ;({ resumedDirectly, outcome: current } = repaired)
    return REPEAT
  })
}

/**
 * How many tasks of the failed run's plan have not landed, counted as the dashboard counts a
 * plan's completion, so a task the run never reached is unfinished. A checkpoint or task packets
 * that cannot be read show no progress, so they count as every task possible.
 */
async function unfinishedTasks(root: string, checkpoint: Checkpoint | undefined): Promise<number> {
  if (checkpoint === undefined) {
    return Number.POSITIVE_INFINITY
  }
  const { tasks, readError } = await readPlanTasks(join(root, checkpoint.planDir))
  if (readError !== undefined || tasks.length === 0) {
    return Number.POSITIVE_INFINITY
  }
  const { completed, total } = taskCompletionCounts(tasks, checkpoint.tasks)
  return total - completed
}

/**
 * The blocker of a run that settled failed, which an automatic repair must
 * remove; `undefined` for any other settlement, a fatal host fault, or a
 * checkpoint that cannot be read, whose report is final.
 */
async function selfRepairCause(
  deps: RunDependencies,
  settlement: RunSettlement,
): Promise<string | undefined> {
  if ("error" in settlement && isFatalRunFault(settlement.error)) {
    return undefined
  }
  try {
    const checkpoint = await loadCheckpoint(deps.root, deps.plan.slug)
    if (checkpoint?.phase !== "failed" || checkpoint.fatalHostFault) {
      return undefined
    }
    const blocker = failureBlocker(checkpoint)
    if (blocker !== undefined) {
      return blocker
    }
    if ("error" in settlement) {
      return errorMessage(settlement.error)
    }
    return settlement.text
  } catch (error) {
    deps.log(`makina could not read the failed run of ${deps.plan.slug}: ${errorMessage(error)}`)
    return undefined
  }
}

/** How a repair that resumed nothing ended: its budget spent (`exhausted`), an unload, or a stop. */
async function repairEnd(
  deps: RunDependencies,
  exhausted: string | undefined,
  end: {
    lifetime: PluginLifetime
    priorAttempts: number | undefined
    stopCause: () => string
    rejected?: true
    lastBlocker?: string
    auto?: ReadonlySet<string>
    budget?: SelfRepairBudget
  },
): Promise<RepairEnd> {
  const { log, root } = deps
  const { slug } = deps.plan
  const { lifetime, priorAttempts, stopCause, rejected, auto } = end
  if (exhausted !== undefined) {
    // The stop marker is what keeps a later load from adopting the run and repairing it again; one
    // a person already wrote stays theirs, and none is written once a live run or admission holds.
    if (!((await liveRunOrAdmission(root, slug)) || (await stopRequested(root, slug)))) {
      const outcome = printableExcerpt(
        withoutSecrets(end.lastBlocker ?? exhausted, secretValues(hostEnvironment(), [])),
        MAX_ROLE_SUMMARY_CHARACTERS,
      )
      await requestStop(root, slug, {
        source: "automatic-repair",
        outcome,
        judged: end.budget?.judged,
      }).catch((error: unknown) =>
        log(`makina could not hold back the repair of ${slug}: ${errorMessage(error)}`),
      )
    }
    if (rejected) {
      return { kind: "stopped", reason: exhausted, providerRejected: true }
    }
    return { kind: "stopped", reason: exhausted }
  }
  if (!lifetime.signal.aborted) {
    return { kind: "stopped", reason: stopCause() }
  }
  if (priorAttempts !== undefined) {
    const marker = {
      at: Date.now(),
      attempts: priorAttempts + 1,
      reason: SELF_REPAIR_REASON,
      repairBudget: end.budget,
      ...autoModeField(auto),
    }
    if (!writeAutoResumeMarker(root, slug, marker)) {
      log(`makina could not record the self-repair automatic resume for ${slug}`)
    }
  }
  return { kind: "unloaded" }
}

/** A failed run's repairs so far: the reloads its marker records, a first resume and the budget left. */
interface RepairAttempts {
  prior: number | undefined
  resumeFirst?: boolean
  budget?: SelfRepairBudget
}

/**
 * Repair a failed run until an admission resumes it, under the plan's
 * kill-switch marker and the plugin lifetime, holding the plan's self-repair
 * lock so stop routes reach the repair. An unload leaves a resume marker so the
 * next makina load continues the repair, unless `attempts.prior` is undefined:
 * a plan refused at a manual start has no saved run a reload could continue.
 * With `attempts.resumeFirst` the run is admitted again once before any repair.
 * The checkouts the saved run left are settled first, as a start settles them;
 * a run that only a person can free of them is not repaired: the repair ends
 * stopped with that refusal before any role is started. A run lock a live run
 * holds, a start a person made meanwhile, ends the repair as yielded, with no stop.
 */
async function repairFailedRun(
  deps: RunDependencies,
  cause: string,
  supervision: RunSupervision,
  attempts: RepairAttempts,
): Promise<ResumedRun | RepairEnd> {
  const { log, root } = deps
  const { slug } = deps.plan
  let release: () => Promise<void>
  try {
    release = await acquireSelfRepairLock(root, slug, deps.runLocks)
  } catch (error) {
    // Only a lock that names a live process is a live supervisor's. Any other refusal (a guard that
    // stayed held, a lock that holds no owner) names what frees it and stops the repair so a person reads it.
    if (error instanceof LockHeldError && error.owner !== undefined) {
      log(`makina leaves the repair of ${slug} to its live supervisor: ${errorMessage(error)}`)
      return { kind: "yielded" }
    }
    return { kind: "stopped", reason: errorMessage(error) }
  }
  try {
    try {
      supervision.onRepairLockAcquired?.()
    } catch (error) {
      return {
        kind: "stopped",
        reason: `could not clear the resume marker for ${slug} (${shownCause(error)})`,
      }
    }
    if (deps.runLocks?.pendingStop) {
      await deps.runLocks.pendingStop()
      const reason = await stopRequestReason(root, slug)
      return { kind: "stopped", reason: reason ?? "the watch stopped before automatic repair" }
    }
    const hold = await repairHold(deps, slug)
    if (hold?.kind === "live-run") {
      log(`makina leaves the repair of ${slug} to the run that holds it: ${hold.cause}`)
      return { kind: "yielded" }
    }
    if (hold !== undefined) {
      const { lifetime } = supervision
      const priorAttempts = attempts.prior
      const { reason } = hold
      return await repairEnd(deps, reason, { lifetime, priorAttempts, stopCause: () => reason })
    }
    return await repairUnderLock(deps, cause, supervision, attempts)
  } finally {
    await release().catch((error: unknown) =>
      log(`makina could not release the self-repair lock of ${slug}: ${errorMessage(error)}`),
    )
  }
}

/** What a supervisor's repairs report to, and where their sessions are tracked. */
interface SupervisedRepairShown {
  readonly operation: Operation
  readonly waitTracker: ReturnType<typeof repairWaitTracker>
  readonly sessions: Set<string>
}

/** Put a supervisor's repairs of the plan on screen, with the blocker they start on. */
async function showSupervisor(
  deps: RunDependencies,
  cause: string,
): Promise<SupervisedRepairShown> {
  const { root, log } = deps
  const { slug } = deps.plan
  // The repair's card says the blocker it works on, which a refused start saves nowhere else.
  const operation = await startAutomaticRepairOperation(root, slug, cause)
  const waitTracker = repairWaitTracker(
    repairStageReport(deps, { root, scope: [slug], operation }),
    log,
  )
  return { operation, waitTracker, sessions: new Set<string>() }
}

/** One repair of the supervised plan, shown on the plan's card and the supervisor's operation. */
function supervisedRepair(
  deps: RunDependencies,
  repairs: RunSupervision["repairs"],
  { operation, waitTracker, sessions }: SupervisedRepairShown,
): (instructions: string, signal: AbortSignal, blocker: string) => Promise<string> {
  return (instructions, signal, blocker) => {
    waitTracker.beginRepair()
    operation.doing({ cause: blocker })
    return repairs.repairAutomatically(deps.root, deps[INVOKING_SESSION_ID_KEY], instructions, {
      signal,
      tracking: trackingInto(sessions),
      scope: [deps.plan.slug],
      operation,
    })
  }
}

/** The repairs of {@link repairFailedRun} once it holds the lock, under their stop monitor. */
async function repairUnderLock(
  deps: RunDependencies,
  cause: string,
  supervision: RunSupervision,
  attempts: RepairAttempts,
): Promise<ResumedRun | RepairEnd> {
  const { prior: priorAttempts, resumeFirst = false, budget = freshBudget() } = attempts
  const { api, log, root, [INVOKING_SESSION_ID_KEY]: invokingSessionId } = deps
  const { slug, relPath: planPath } = deps.plan
  const { lifetime, repairs } = supervision
  const shown = await showSupervisor(deps, cause)
  const { operation, waitTracker, sessions: repairSessions } = shown
  const monitor = startStopMonitor({
    root,
    slug,
    api,
    sessions: repairSessions,
    parentSignal: lifetime.signal,
    log,
  })
  const { signal: stop } = monitor.controller
  const stopCause = () => parentAbortCause(stop.reason)
  try {
    const resumed = await repairUntilResumed({
      planPath,
      cause,
      repair: supervisedRepair(deps, repairs, shown),
      resume: () =>
        resumeRepairedRun(deps, { ...supervision, repairBudget: budget }, priorAttempts, stop),
      notice: (text) => notifier(api, invokingSessionId).notice(text, stop),
      log,
      signal: stop,
      delay: abortableDelay,
      reportWait: (note) => waitTracker.wait(note),
      resumeFirst,
      budget,
    })
    if (resumed && "outcome" in resumed) {
      return resumed
    }
    waitTracker.settle(stopCause())
    if (await liveRunOrAdmission(root, slug)) {
      log(`makina leaves the repair of ${slug} to the run that holds it`)
      return { kind: "yielded" }
    }
    return await repairEnd(deps, resumed?.exhausted, {
      lifetime,
      priorAttempts,
      stopCause,
      rejected: resumed?.rejected,
      lastBlocker: resumed?.lastBlocker,
      auto: supervision.auto,
      budget,
    })
  } finally {
    waitTracker.settle(stopCause())
    await operation.settle()
    monitor.dispose()
  }
}

/** Admit a repaired run again with its plan and settings reloaded, since the repair may have amended them. */
async function resumeRepairedRun(
  deps: RunDependencies,
  supervision: RunSupervision,
  priorAttempts: number | undefined,
  caller: AbortSignal,
): Promise<SelfRepairAdmission> {
  try {
    const dependencies = await runDependencies(deps, deps.plan.relPath)
    const admission = await admitBackgroundRun({
      ...supervision,
      priorAttempts,
      dependencies,
      caller,
      allowSelfRepair: true,
    })
    switch (admission.kind) {
      case "started":
        return { outcome: admission.outcome }
      case "refused":
        return { refused: admission.message }
      case "failed":
        throw admission.error
      default:
        if (admission.outcome) {
          return { outcome: admission.outcome }
        }
        return { refused: "the repaired run was cancelled before admission" }
    }
  } catch (error) {
    journalFailure("repaired run admission", error)
    return fatalRepairEnd(error, deps.plan.relPath) ?? { refused: errorMessage(error) }
  }
}

export { repairEnd, repairFailedRun, superviseRun }
