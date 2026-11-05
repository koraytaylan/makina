/** Supervision of a background run that repairs a failed run automatically and admits it again. */
import {
  backgroundRunKey,
  backgroundRunResumeAttempts,
  SELF_REPAIR_REASON,
  writeAutoResumeMarker,
} from "./backgroundRun.ts"
import { loadCheckpoint } from "./checkpoint.ts"
import { acquireSelfRepairLock, LockHeldError } from "./checkpointLock.ts"
import { errorMessage } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import { admitBackgroundRun, runDependencies } from "./pluginAdmission.ts"
import type { RepairEnd, RunDependencies, RunSettlement, RunSupervision } from "./pluginContract.ts"
import { abortableDelay, trackingInto } from "./pluginLifetime.ts"
import { parentAbortCause, startStopMonitor } from "./runControl.ts"
import {
  isFatalRunFault,
  repairUntilResumed,
  resumesDirectly,
  type SelfRepairAdmission,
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
  // A run resumed directly after a role delivery failure is repaired if it fails that way again.
  let resumedDirectly = false
  return repeatSequentially(async (): Promise<RunSettlement | typeof REPEAT> => {
    const settlement = await settleRun(deps, current)
    const cause = await selfRepairCause(deps, settlement)
    if (cause === undefined) {
      return settlement
    }
    const resumeFirst = "error" in settlement && resumesDirectly(settlement.error, resumedDirectly)
    resumedDirectly = resumeFirst
    const repaired = await repairFailedRun(deps, cause, supervision, {
      prior: priorAttempts,
      resumeFirst,
    })
    if ("kind" in repaired) {
      return { ...settlement, repair: repaired }
    }
    current = repaired.outcome
    return REPEAT
  })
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
    if (checkpoint?.phase !== "failed") {
      return undefined
    }
    if (checkpoint.failureReason !== undefined) {
      return checkpoint.failureReason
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

/**
 * Repair a failed run until an admission resumes it, under the plan's
 * kill-switch marker and the plugin lifetime, holding the plan's self-repair
 * lock so stop routes reach the repair. An unload leaves a resume marker so the
 * next makina load continues the repair, unless `attempts.prior` is undefined:
 * a plan refused at a manual start has no saved run a reload could continue.
 * With `attempts.resumeFirst` the run is admitted again once before any repair.
 */
async function repairFailedRun(
  deps: RunDependencies,
  cause: string,
  supervision: RunSupervision,
  attempts: { prior: number | undefined; resumeFirst?: boolean },
): Promise<{ outcome: Promise<string> } | RepairEnd> {
  const { prior: priorAttempts, resumeFirst = false } = attempts
  const { api, log, root, [INVOKING_SESSION_ID_KEY]: invokingSessionId } = deps
  const { slug, relPath: planPath } = deps.plan
  const { lifetime, repairs } = supervision
  let release: () => Promise<void>
  try {
    release = await acquireSelfRepairLock(root, slug)
  } catch (error) {
    if (error instanceof LockHeldError) {
      log(`makina leaves the repair of ${slug} to its live supervisor: ${errorMessage(error)}`)
      return { kind: "yielded" }
    }
    return { kind: "stopped", reason: errorMessage(error) }
  }
  // The repair's own sessions: a stop interrupts exactly the ones this repair spawned.
  const repairSessions = new Set<string>()
  const monitor = startStopMonitor({
    root,
    slug,
    api,
    sessions: repairSessions,
    parentSignal: lifetime.signal,
    log,
  })
  try {
    const resumed = await repairUntilResumed({
      planPath,
      cause,
      repair: (instructions, signal) =>
        repairs.repairAutomatically(root, invokingSessionId, instructions, {
          signal,
          tracking: trackingInto(repairSessions),
        }),
      resume: () => resumeRepairedRun(deps, supervision),
      notice: (text) => notifier(api, invokingSessionId).notice(text),
      log,
      signal: monitor.controller.signal,
      delay: abortableDelay,
      resumeFirst,
    })
    if (resumed) {
      return resumed
    }
    if (lifetime.signal.aborted) {
      if (priorAttempts === undefined) {
        return { kind: "unloaded" }
      }
      const marker = { at: Date.now(), attempts: priorAttempts + 1, reason: SELF_REPAIR_REASON }
      if (!writeAutoResumeMarker(root, slug, marker)) {
        log(`makina could not record the self-repair automatic resume for ${slug}`)
      }
      return { kind: "unloaded" }
    }
    return { kind: "stopped", reason: parentAbortCause(monitor.controller.signal.reason) }
  } finally {
    monitor.dispose()
    await release().catch((error: unknown) =>
      log(`makina could not release the self-repair lock of ${slug}: ${errorMessage(error)}`),
    )
  }
}

/** Admit a repaired run again with its plan and settings reloaded, since the repair may have amended them. */
async function resumeRepairedRun(
  deps: RunDependencies,
  supervision: RunSupervision,
): Promise<SelfRepairAdmission> {
  try {
    const dependencies = await runDependencies(deps, deps.plan.relPath)
    const admission = await admitBackgroundRun({ ...supervision, dependencies })
    switch (admission.kind) {
      case "started":
        return { outcome: admission.outcome }
      case "refused":
        return { refused: admission.message }
      case "failed":
        return { refused: errorMessage(admission.error) }
      default:
        if (admission.outcome) {
          return { outcome: admission.outcome }
        }
        return { refused: "the repaired run was cancelled before admission" }
    }
  } catch (error) {
    return { refused: errorMessage(error) }
  }
}

export { repairFailedRun, superviseRun }
