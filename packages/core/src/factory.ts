import { mkdir, realpath } from "node:fs/promises"
import { dirname, join } from "node:path"
import { clearAutoResumeMarker } from "./backgroundRun.ts"
import { loadCheckpoint, saveCheckpoint, slugDir } from "./checkpoint.ts"
import { acquireAdmissionLock, acquireLock, underLockGuard } from "./checkpointLock.ts"
import { requireAutomaticStart } from "./checkpointStop.ts"
import { ACTIVE_RUN_PHASES, type Checkpoint } from "./checkpointTypes.ts"
import { applyFactoryConfig } from "./config.ts"
import { inFlightRefusal } from "./deliveryInFlight.ts"
import { failAfterCleanup } from "./dispose.ts"
import { asRefusal, errorMessage } from "./errorMessage.ts"
import { clearRunActivity, publishSetupStep } from "./factoryActivity.ts"
import {
  type AdmissionRefusal,
  admissionDecision,
  busyRefusal,
  INTERRUPTED_BEFORE_START,
  monitoredAdmission,
  type RoleModelResolution,
  recordedAdmissionRefusal,
  unrepairable,
} from "./factoryAdmission.ts"
import { freshRunWithoutBranch } from "./factoryCheckpoint.ts"
import { migrateLocalSettings } from "./factoryLocalSettings.ts"
import { runLockedFactory } from "./factoryLocked.ts"
import { settled } from "./factoryRoleSessions.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { feedbackAdmission, isFeedbackRun } from "./feedbackAdmission.ts"
import { PRIVATE_DIRECTORY_MODE } from "./fsPath.ts"
import { holdGateSlotLimit } from "./gateSlots.ts"
import { journalFailure } from "./journal.ts"
import { settleAndTell } from "./leftCheckouts.ts"
import { type StopMonitor, startStopMonitor } from "./runControl.ts"
import { type ReapResult, reapRunProcesses } from "./runProcessReap.ts"
import { withRunTiming } from "./runTiming.ts"
import { deliveryResumeRefusal } from "./services.ts"
import { takeActivityWarnings } from "./sessionActivity.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "./stateHome.ts"
import { unattendedGateIssue } from "./verificationScope.ts"

/**
 * Separator placed before the activity delivery warnings appended to a settled
 * run's report or failure; a {@link LOCK_RELEASE_FAILED_PREFIX} note may follow
 * the warnings, so a consumer splitting off trailing notes must split at
 * whichever of the two prefixes comes first.
 */
const ACTIVITY_WARNINGS_PREFIX = "\nActivity delivery warning(s): "

/** Either a refusal returned before admission or a started run whose promise settles with its report. */
type FactoryStart = AdmissionRefusal | { kind: "started"; outcome: Promise<string> }

/**
 * Kill every process still running in the plan's state directory: nothing a run starts may outlive it, whether it
 * settles, is stopped, or its host ends. Called under the run's lock, so no other live run shares those checkouts.
 */
function reapRunLeftovers(deps: FactoryDeps): Promise<ReapResult> {
  return reapRunProcesses(slugDir(deps.root, deps.plan.slug), deps.log)
}

async function executeStartedFactory(
  deps: FactoryDeps,
  runDeps: FactoryDeps,
  monitor: StopMonitor,
  release: () => Promise<void>,
): Promise<string> {
  // Take over before admission releases its limit, through settlement of the background run.
  using _runningLimit = holdGateSlotLimit(deps.config.gateSlots)
  const run = await settled(
    (async () => {
      // Loaded once under the lock: nothing before initializeCheckpoint writes it.
      await publishSetupStep(runDeps, "Reading the saved run.")
      const saved = await loadCheckpoint(deps.root, deps.plan.slug)
      if (await freshRunWithoutBranch(deps, saved)) {
        await publishSetupStep(runDeps, "Checking the local settings.")
        if (!(await migrateLocalSettings(deps.root))) {
          deps.log(
            "local settings migration deferred until after landing: the base checkout has uncommitted changes",
          )
        }
      }
      return withRunTiming(deps.plan.slug, () => runLockedFactory(runDeps, saved))
    })(),
  )
  // Nothing the run started may outlive it: kill whatever still runs in its state directory before the lock
  // is released, so a leftover shell or dev server never keeps a settled run's checkouts busy.
  await reapRunLeftovers(deps)
  const suffix = await outcomeNotes(deps, monitor, release)
  if (!("error" in run)) {
    return `${run.value}${suffix}`
  }
  if (suffix === "") {
    throw run.error
  }
  throw new Error(`${errorMessage(run.error)}${suffix}`, { cause: run.error })
}

/**
 * An admission already counts as in flight. Check the repository before publishing either
 * lock, and release the repository guard before preflight or recording a refusal.
 */
async function acquireStartLocks(deps: FactoryDeps, options: { allowSelfRepair?: boolean }) {
  const { root, plan, config, runLocks } = deps
  const cleanup: (() => Promise<void>)[] = []
  const takeLocks = async () => {
    const releaseAdmission = await acquireAdmissionLock(root, plan.slug, {
      ...options,
      runLocks,
      ...(deps.unattended && { beforeClearStop: () => requireAutomaticStart(root, plan.slug) }),
    })
    cleanup.push(releaseAdmission)
    const release = await acquireLock(root, plan.slug, { runLocks })
    cleanup.unshift(release)
    return { release, releaseAdmission }
  }
  try {
    if (config.delivery === undefined) {
      return await takeLocks()
    }
    const repository = await repositoryIdentity(await realpath(root))
    const guard = join(makinaStateHome(), "delivery", `${repoKey(repository)}.guard`)
    await mkdir(dirname(guard), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    return await underLockGuard(
      guard,
      "another delivery start is checking in-flight plans",
      async () => {
        const refused = await inFlightRefusal(root, plan.slug, config)
        if (refused !== undefined) {
          return { refused }
        }
        return takeLocks()
      },
    )
  } catch (error) {
    return failAfterCleanup(error, cleanup, "factory start")
  }
}

/**
 * Hold admission through preflight so the dashboard can show the start and a stop can reach it.
 * Check a background caller's stop marker before handing off to a run or automatic repair.
 * After admission, the background run owns the run lock until settlement.
 * @throws {LockHeldError} When the plan's locks or the delivery guard are contested.
 * @throws {Error} When model resolution or post-lock setup fails.
 */
async function startFactory(
  deps: FactoryDeps,
  options: { allowSelfRepair?: boolean; checkCallerStop?: () => Promise<boolean> } = {},
): Promise<FactoryStart> {
  if (deps.signal?.aborted) {
    return unrepairable(INTERRUPTED_BEFORE_START)
  }
  applyFactoryConfig(deps.config)
  const lock = await acquireStartLocks(deps, options)
  if ("refused" in lock) {
    return busyRefusal(await recordedAdmissionRefusal(deps, lock.refused))
  }
  const { release, releaseAdmission } = lock
  using _admissionLimit = holdGateSlotLimit(deps.config.gateSlots)
  await reapRunLeftovers(deps)
  const sessions = new Set<string>()
  const monitor = startStopMonitor({
    root: deps.root,
    slug: deps.plan.slug,
    api: deps.api,
    sessions,
    parentSignal: deps.signal,
    log: deps.log,
  })
  let runDeps: FactoryDeps
  try {
    const { signal } = monitor.controller
    const admission = await monitoredAdmission(admitRun({ ...deps, signal }), signal)
    if (admission.kind === "refused") {
      await abandonAdmission(deps, monitor, release)
      const message = await recordedAdmissionRefusal(deps, admission.message)
      await options.checkCallerStop?.()
      return { ...admission, message }
    }
    runDeps = await admitLockedRun(admission.roleDeps, sessions)
    if (await options.checkCallerStop?.()) {
      await abandonAdmission(deps, monitor, release)
      return unrepairable(INTERRUPTED_BEFORE_START)
    }
  } catch (error) {
    journalFailure("run setup", error, { plan: deps.plan.slug })
    await abandonAdmission(deps, monitor, release)
    throw error
  } finally {
    await releaseAdmission().catch((error: unknown) =>
      deps.log(`Factory ${deps.plan.slug}: admission lock release failed: ${errorMessage(error)}`),
    )
  }
  return { kind: "started", outcome: executeStartedFactory(deps, runDeps, monitor, release) }
}

/**
 * Under the run lock, settle an abandoned run, then admit the run: a feedback round on its own
 * rules ({@link feedbackAdmission}), any other run through the full admission, once the checkouts
 * its saved run left holding work nothing accepted are settled, so the readiness proof judges the
 * tree the run goes on from.
 */
async function admitRun(deps: FactoryDeps): Promise<RoleModelResolution> {
  await settleAbandonedRun(deps)
  const saved = await loadCheckpoint(deps.root, deps.plan.slug)
  if (saved?.delivery !== undefined && saved.phase !== "landed") {
    const refusal = await deliveryResumeRefusal(deps, saved.delivery)
    if (refusal !== undefined) {
      return unrepairable(refusal)
    }
  }
  const issue = unattendedGateIssue(deps, saved?.delivery?.round)
  if (issue !== undefined) {
    return unrepairable(asRefusal(issue))
  }
  if (isFeedbackRun(saved)) {
    return feedbackAdmission(deps)
  }
  return (await leftCheckoutsRefusal(deps, saved)) ?? admissionDecision(deps)
}

/**
 * Settle the checkouts the saved run left holding work nothing accepted and tell what was settled
 * ({@link settleAndTell}).
 * @returns The refusal of a checkout the host could not settle, which only a person can return, so
 *   no plan repair corrects it; undefined once every record is settled.
 */
async function leftCheckoutsRefusal(
  deps: FactoryDeps,
  saved: Checkpoint | undefined,
): Promise<AdmissionRefusal | undefined> {
  if (saved === undefined) {
    return undefined
  }
  try {
    await settleAndTell(deps, saved)
    return undefined
  } catch (error) {
    return unrepairable(asRefusal(errorMessage(error)))
  }
}

/**
 * The activity warnings and lock release note that follow a run's outcome. The monitor is disposed and
 * the lock released before they are read, so both settle first.
 */
async function outcomeNotes(
  deps: FactoryDeps,
  monitor: ReturnType<typeof startStopMonitor>,
  release: Awaited<ReturnType<typeof acquireLock>>,
): Promise<string> {
  const warnings = takeActivityWarnings(deps.api, deps.invokingSessionID)
  monitor.dispose()
  const releaseNote = await releaseSettledRun(deps, release)
  let warningText = ""
  if (warnings.length > 0) {
    warningText = `${ACTIVITY_WARNINGS_PREFIX}${warnings.join("; ")}`
  }
  return `${warningText}${releaseNote}`
}

/** The stop cause recorded for a run whose host process ended before it settled. */
const ABANDONED_RUN_CAUSE = "interrupted: the host process ended before the run settled"

/**
 * Under a freshly acquired run lock no live run owns the plan, so a checkpoint
 * still in an active phase belongs to a run whose host process ended (a crash,
 * kill or restart) before it could record its own stop. Record that stop and
 * its cause, keeping every other field, so admission resumes it like any
 * stopped run, interrupted integration edits included.
 */
async function settleAbandonedRun(deps: FactoryDeps): Promise<void> {
  const saved = await loadCheckpoint(deps.root, deps.plan.slug)
  if (!(saved && ACTIVE_RUN_PHASES.has(saved.phase))) {
    return
  }
  const { phase } = saved
  saved.phase = "stopped"
  saved.stopReason = ABANDONED_RUN_CAUSE
  await saveCheckpoint(deps.root, saved)
  deps.log(
    `${deps.plan.slug}: the previous run was still ${phase} when its host process ended; recorded it as stopped so it resumes`,
  )
}

/** Separator placed before the note that a settled run could not release its lock. */
const LOCK_RELEASE_FAILED_PREFIX = "\nRun lock release failed: "

/**
 * Release a settled run's lock without letting a release failure replace the
 * run's own report or failure: the failure is logged and returned as a note
 * appended to that outcome, because the next run would refuse on that lock.
 * @returns An empty string on success, otherwise the release-failure note.
 */
async function releaseSettledRun(deps: FactoryDeps, release: () => Promise<void>): Promise<string> {
  try {
    await release()
    return ""
  } catch (error) {
    const detail = `${errorMessage(error)}; remove the plan's run lock before the next run`
    deps.log(`Factory ${deps.plan.slug}: lock release after the run settled failed: ${detail}`)
    return `${LOCK_RELEASE_FAILED_PREFIX}${detail}`
  }
}

/** Dispose the monitor and release the lock of a run that was never admitted. */
async function abandonAdmission(
  deps: FactoryDeps,
  monitor: StopMonitor,
  release: () => Promise<void>,
): Promise<void> {
  monitor.dispose()
  await release().catch((releaseError: unknown) =>
    deps.log(
      `Factory ${deps.plan.slug}: lock release after failed admission failed: ${errorMessage(releaseError)}`,
    ),
  )
}

/**
 * Clear stale run activity once
 * preflight has admitted the run. The admitted run's log prefixes every line
 * with `Factory <slug>: ` exactly once, so interleaved concurrent runs stay
 * attributable; run-scoped callers therefore never add that prefix themselves.
 */
async function admitLockedRun(deps: FactoryDeps, sessions: Set<string>): Promise<FactoryDeps> {
  await clearRunActivity(deps)
  clearAutoResumeMarker(deps.root, deps.plan.slug)
  const { slug } = deps.plan
  return {
    ...deps,
    log: (message) => deps.log(`Factory ${slug}: ${message}`),
    trackSession: (sessionId) => sessions.add(sessionId),
    untrackSession: (sessionId) => sessions.delete(sessionId),
  }
}

/**
 * Execute or resume an approved plan through development, gates, review, and landing.
 * Requires the configured base branch checked out with its plan records committed, and completed
 * plan dependencies; any other uncommitted change in that checkout is the person's and is kept.
 * The host owns commits, worktrees, and checkpoint writes; interrupted work is preserved.
 * Test seam: awaits {@link startFactory}'s admission and background outcome;
 * production (packages/core/src/pluginAdmission.ts) calls {@link startFactory} directly. Returns a
 * human-readable outcome or preflight refusal; the lock is released by
 * {@link startFactory} before this resolves.
 * @throws {Error} When lock acquisition or host lifecycle operations fail.
 */
async function runFactory(deps: FactoryDeps): Promise<string> {
  const start = await startFactory(deps)
  if (start.kind === "refused") {
    return start.message
  }
  return start.outcome
}

export type { FactoryDeps } from "./factoryTypes.ts"

export type { FactoryStart }
export { ACTIVITY_WARNINGS_PREFIX, LOCK_RELEASE_FAILED_PREFIX, runFactory, startFactory }
