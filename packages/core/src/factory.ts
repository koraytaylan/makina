import { mkdir, realpath } from "node:fs/promises"
import { dirname, join } from "node:path"
import { clearAutoResumeMarker } from "./backgroundRun.ts"
import { loadCheckpoint, saveCheckpoint, slugDir } from "./checkpoint.ts"
import { acquireLock, underLockGuard } from "./checkpointLock.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { applyFactoryConfig } from "./config.ts"
import { inFlightRefusal } from "./deliveryInFlight.ts"
import { asRefusal, errorMessage } from "./errorMessage.ts"
import { clearRunActivity } from "./factoryActivity.ts"
import {
  type AdmissionRefusal,
  admissionDecision,
  announceRoleModels,
  busyRefusal,
  INTERRUPTED_BEFORE_START,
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
import { deliveryResumeRefusal } from "./services.ts"
import { takeActivityWarnings } from "./sessionActivity.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "./stateHome.ts"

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

/**
 * Lock, preflight, and begin a run without waiting for task or integration work.
 * The run lock is taken before the expensive witness preflight, so a live run
 * refuses immediately, two preflights never race, and the stop monitor already
 * watches the plan's kill-switch marker: `/makina-stop-plan`, the dashboard and
 * the TUI kill switch can cancel preflight witnesses, and a stop observed before
 * admission refuses the run. Every role model is resolved against the main-chat
 * selection and the catalog before preflight starts, so a missing selection or an
 * unavailable configured model refuses before any witness runs. A refusal
 * resolves from this call before any background run starts, so invalid input
 * never starts hidden work. The started outcome releases the lock when it
 * settles and reports activity warnings; a refusal or failure before admission
 * disposes the monitor and releases the lock before returning or propagating.
 * @throws {LockHeldError} When the plan's run lock is live or contested.
 * @throws {Error} When model resolution or post-lock setup fails.
 */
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
      const saved = await loadCheckpoint(deps.root, deps.plan.slug)
      if ((await freshRunWithoutBranch(deps, saved)) && !(await migrateLocalSettings(deps.root))) {
        deps.log(
          "local settings migration deferred until after landing: the base checkout has uncommitted changes",
        )
      }
      return runLockedFactory(runDeps, saved)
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
 * Acquire the plan's run lock; when request delivery is configured, serialize the
 * one-in-flight check and lock acquisition under one repository-level guard so two
 * concurrent starts never acquire both locks and mutually refuse.
 */
async function acquireStartLock(
  deps: FactoryDeps,
): Promise<{ readonly release: () => Promise<void> } | { readonly refused: string }> {
  const takeLock = () => acquireLock(deps.root, deps.plan.slug, { clearsLeftoverStop: true })
  if (deps.config.delivery === undefined) {
    return { release: await takeLock() }
  }
  const repository = await repositoryIdentity(await realpath(deps.root))
  const guard = join(makinaStateHome(), "delivery", `${repoKey(repository)}.guard`)
  await mkdir(dirname(guard), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  return underLockGuard(guard, "another delivery start is checking in-flight plans", async () => {
    const inFlight = await inFlightRefusal(deps.root, deps.plan.slug, deps.config)
    if (inFlight !== undefined) {
      return { refused: inFlight }
    }
    return { release: await takeLock() }
  })
}

async function startFactory(deps: FactoryDeps): Promise<FactoryStart> {
  if (deps.signal?.aborted) {
    return unrepairable(INTERRUPTED_BEFORE_START)
  }
  applyFactoryConfig(deps.config)
  const lock = await acquireStartLock(deps)
  if ("refused" in lock) {
    return busyRefusal(await recordedAdmissionRefusal(deps, lock.refused))
  }
  const { release } = lock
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
    const admission = await admitRun(deps, monitor.controller.signal)
    if (admission.kind === "refused") {
      await abandonAdmission(deps, monitor, release)
      return { ...admission, message: await recordedAdmissionRefusal(deps, admission.message) }
    }
    runDeps = await admitLockedRun(deps, admission.roleDeps, monitor, sessions)
  } catch (error) {
    journalFailure("run setup", error, { plan: deps.plan.slug })
    await abandonAdmission(deps, monitor, release)
    throw error
  }
  return { kind: "started", outcome: executeStartedFactory(deps, runDeps, monitor, release) }
}

/**
 * Under the run lock, settle an abandoned run, then admit the run: a feedback round on its own
 * rules ({@link feedbackAdmission}), any other run through the full admission, once the checkouts
 * its saved run left holding work nothing accepted are settled, so the readiness proof judges the
 * tree the run goes on from.
 */
async function admitRun(deps: FactoryDeps, signal: AbortSignal): Promise<RoleModelResolution> {
  await settleAbandonedRun(deps)
  const saved = await loadCheckpoint(deps.root, deps.plan.slug)
  if (saved?.delivery !== undefined && saved.phase !== "landed") {
    const refusal = await deliveryResumeRefusal(deps, saved.delivery)
    if (refusal !== undefined) {
      return unrepairable(refusal)
    }
  }
  if (isFeedbackRun(saved)) {
    return feedbackAdmission(deps, signal)
  }
  return (await leftCheckoutsRefusal(deps, saved)) ?? admissionDecision(deps, signal)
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

/** Checkpoint phases a run holds only while its owner is live. */
const ACTIVE_RUN_PHASES: ReadonlySet<Checkpoint["phase"]> = new Set([
  "running",
  "stopping",
  "integrating",
])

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
 * Announce the resolved role models and clear stale run activity once
 * preflight has admitted the run. The admitted run's log prefixes every line
 * with `Factory <slug>: ` exactly once, so interleaved concurrent runs stay
 * attributable; run-scoped callers therefore never add that prefix themselves.
 */
async function admitLockedRun(
  deps: FactoryDeps,
  roleDeps: FactoryDeps,
  monitor: StopMonitor,
  sessions: Set<string>,
): Promise<FactoryDeps> {
  await announceRoleModels(deps, roleDeps)
  await clearRunActivity(deps)
  clearAutoResumeMarker(deps.root, deps.plan.slug)
  const { slug } = deps.plan
  return {
    ...roleDeps,
    log: (message) => roleDeps.log(`Factory ${slug}: ${message}`),
    signal: monitor.controller.signal,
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
