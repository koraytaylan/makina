import { join } from "node:path"
import { attemptRecordDirectory, recordNote, writeAttemptRecord } from "./attemptRecord.ts"
import { clearAutoResumeMarker } from "./backgroundRun.ts"
import {
  integrationWorktreePath,
  loadCheckpoint,
  planBranchName,
  saveCheckpoint,
} from "./checkpoint.ts"
import { acquireLock } from "./checkpointLock.ts"
import { asRefusal, errorMessage } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import {
  assertOwnedBranchCheckout,
  clearRunActivity,
  concurrentFailure,
  type FactoryDeps,
  type LandingSerializer,
  persistFailure,
  persistStop,
  repairFactoryPlanRecord,
  resolvedRoleModel,
  runStopRequested,
  settled,
  stopCause,
} from "./factoryContext.ts"
import {
  finalizeFactoryRun,
  lastIntegrationAction,
  migrateLocalSettings,
  stoppedReport,
} from "./factoryFinalize.ts"
import {
  type AdmissionOutcome,
  type AdmissionPrecheck,
  configuredModelIssue,
  implementationAdmission,
  implementationPrecheck,
} from "./feasibility.ts"
import { pathPresent } from "./fsPath.ts"
import {
  branchExists,
  branchHead,
  gitOk,
  isAncestor,
  revParse,
  serializedWorktree,
  shortOid,
} from "./git.ts"
import { ignoreRejection } from "./noop.ts"
import { INTEGRATION_CHECKOUT_NAME, loadPlan } from "./plan.ts"
import { preserveIntegrationEdits } from "./recover.ts"
import { committedTaskLanding } from "./repair.ts"
import { parentAbortCause, type StopMonitor, startStopMonitor } from "./runControl.ts"
import { isFatalRunFault } from "./selfRepair.ts"
import { createSerializer, forEachSequentially, mapSequentially } from "./sequential.ts"
import { resolveRoleModels, roleMilestone, takeActivityWarnings } from "./sessions.ts"
import { createTaskPool, landedCount, runnableTasks, runTaskWorkers } from "./taskPool.ts"
import { cleanUpLandedTask } from "./taskRun.ts"
import { tokenRecorder } from "./tokenUsage.ts"
import type { Checkpoint, Plan } from "./types.ts"

/** Refusal for a run whose caller was interrupted before the run was admitted. */
const INTERRUPTED_BEFORE_START = "stopped safely before starting: implementation was interrupted"

/**
 * Separator placed before the activity delivery warnings appended to a settled
 * run's report or failure; a {@link LOCK_RELEASE_FAILED_PREFIX} note may follow
 * the warnings, so a consumer splitting off trailing notes must split at
 * whichever of the two prefixes comes first.
 */
const ACTIVITY_WARNINGS_PREFIX = "\nActivity delivery warning(s): "

/**
 * A run refused before admission; `repairable` when the refusal names a defect
 * of the plan that the repair workflow may correct (see {@link AdmissionOutcome}).
 */
interface AdmissionRefusal {
  kind: "refused"
  message: string
  repairable: boolean
}

/** Either a refusal returned before admission or a started run whose promise settles with its report. */
type FactoryStart = AdmissionRefusal | { kind: "started"; outcome: Promise<string> }

/** A refusal no plan repair can correct. */
function unrepairable(message: string): AdmissionRefusal {
  return { kind: "refused", message, repairable: false }
}

/** Make the resolved role models and a shared-reviewer blind spot visible before work starts. */
function announceRoleModels(deps: FactoryDeps, roleDeps: FactoryDeps): void {
  const orchestrator = resolvedRoleModel(roleDeps.config, "orchestrator")
  const developer = resolvedRoleModel(roleDeps.config, "developer")
  const reviewer = resolvedRoleModel(roleDeps.config, "reviewer")
  const architect = resolvedRoleModel(roleDeps.config, "architect")
  const sharedReviewModel = developer === reviewer
  let choice:
    | ""
    | " Developer and reviewer share one model; configure [models].reviewer for a stronger independent review on large plans."
  if (sharedReviewModel) {
    choice =
      " Developer and reviewer share one model; configure [models].reviewer for a stronger independent review on large plans."
  } else {
    choice = ""
  }
  ignoreRejection(
    roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Models: orchestrator ${orchestrator}; developer ${developer}; reviewer ${reviewer}; architect ${architect}.${choice}`,
      { stage: "preflight" },
    ),
  )
}

/**
 * Announce preflight work, then refuse a plan whose plan, saved-baseline or
 * witness readiness check fails. Role models were already resolved by
 * {@link resolveRoleDependencies}; the ignore-rule commit belongs to the later
 * `migrateLocalSettings`.
 */
function preflightRefusal(deps: FactoryDeps): Promise<AdmissionRefusal | undefined> {
  ignoreRejection(
    roleMilestone(
      deps.api,
      deps.invokingSessionID,
      "Makina implementation: validating the plan, saved baseline, and approved execution witnesses before admission; this can take a few minutes.",
      { stage: "preflight" },
    ),
  )
  const { root, plan, config, log, signal } = deps
  // A failed proof or plan record is the plan's defect; a fatal host fault is not.
  return admissionRefusalOf(
    () =>
      implementationAdmission(root, plan, config, {
        log,
        signal,
        modelGrammar: deps.api.modelGrammar,
      }),
    (error) => !isFatalRunFault(error),
  )
}

/**
 * The refusal or "nothing to run" outcome `work` returns, or a refusal naming
 * the error it throws, repairable as `thrownRepairable` judges that error.
 */
async function admissionRefusalOf(
  work: () => Promise<AdmissionOutcome | AdmissionPrecheck>,
  thrownRepairable: (error: unknown) => boolean,
): Promise<AdmissionRefusal | undefined> {
  try {
    const outcome = await work()
    if (outcome.kind === "refused") {
      return { kind: "refused", message: outcome.reason, repairable: outcome.repairable }
    }
    if (outcome.kind === "nothing") {
      return unrepairable(outcome.reason)
    }
    return undefined
  } catch (error) {
    return {
      kind: "refused",
      message: asRefusal(errorMessage(error)),
      repairable: thrownRepairable(error),
    }
  }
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
async function startFactory(deps: FactoryDeps): Promise<FactoryStart> {
  if (deps.signal?.aborted) {
    return unrepairable(INTERRUPTED_BEFORE_START)
  }
  const release = await acquireLock(deps.root, deps.plan.slug)
  // acquireLock already cleared any leftover stop marker before run.lock became
  // visible, so a marker written from here on targets this run and must survive.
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
    await settleAbandonedRun(deps)
    const admission = await admissionDecision(deps, monitor.controller.signal)
    if (admission.kind === "refused") {
      await abandonAdmission(deps, monitor, release)
      return { ...admission, message: await recordedAdmissionRefusal(deps, admission.message) }
    }
    runDeps = await admitLockedRun(deps, admission.roleDeps, monitor, sessions)
  } catch (error) {
    // Nothing owns the lock until the outcome exists; release it here so a
    // setup failure cannot leave a live-looking lock for this server's pid.
    await abandonAdmission(deps, monitor, release)
    throw error
  }
  const outcome = (async () => {
    const run = await settled(
      (async () => {
        // Loaded once under the lock: nothing before initializeCheckpoint writes it.
        const saved = await loadCheckpoint(deps.root, deps.plan.slug)
        if (
          (await freshRunWithoutBranch(deps, saved)) &&
          !(await migrateLocalSettings(deps.root))
        ) {
          deps.log(
            "local settings migration deferred until after landing: the base checkout has uncommitted changes",
          )
        }
        return runLockedFactory(runDeps, saved)
      })(),
    )
    const suffix = await outcomeNotes(deps, monitor, release)
    if (!("error" in run)) {
      return `${run.value}${suffix}`
    }
    if (suffix === "") {
      throw run.error
    }
    throw new Error(`${errorMessage(run.error)}${suffix}`, { cause: run.error })
  })()
  return { kind: "started", outcome }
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

/**
 * Order admission from cheapest to most expensive: the reserved task id and the
 * structural repository/plan checks, then every role model, then the witness
 * preflight under the stop monitor's signal. A structural refusal or "nothing
 * to run" therefore never reads the invoking session, and an unrunnable model
 * configuration refuses before the multi-minute preflight spends any work. The
 * preflight reruns the structural checks inside the shared admission proof. A
 * stop observed during or right after preflight refuses admission and names its
 * cause, even when an interrupted witness would otherwise report an unrelated
 * failure.
 * @throws {Error} When the main chat has no selected model or an inherited model is unavailable.
 */
async function admissionDecision(
  deps: FactoryDeps,
  signal: AbortSignal,
): Promise<RoleModelResolution> {
  const reserved = reservedTaskIdRefusal(deps.plan)
  if (reserved !== undefined) {
    return { kind: "refused", message: reserved, repairable: true }
  }
  const structural = await structuralRefusal(deps)
  if (structural !== undefined) {
    return structural
  }
  const resolution = await resolveRoleDependencies(deps)
  if (resolution.kind === "refused") {
    return resolution
  }
  const refusal = await preflightRefusal({ ...deps, signal })
  if (signal.aborted) {
    return unrepairable(`stopped safely before admission: ${parentAbortCause(signal.reason)}`)
  }
  return refusal ?? resolution
}

/** The cheap structural admission refusal or "nothing to run" outcome; a failed read refuses too. */
function structuralRefusal(deps: FactoryDeps): Promise<AdmissionRefusal | undefined> {
  return admissionRefusalOf(
    () => implementationPrecheck(deps.root, deps.plan, deps.config),
    () => false,
  )
}

/**
 * Refuse a plan whose task id names the integration checkout: task checkouts
 * live at `wt/<task id>` beside `wt/plan`, so such a task would resume in the
 * integration checkout and commit straight onto the plan branch.
 */
function reservedTaskIdRefusal(plan: Plan): string | undefined {
  const task = plan.tasks.find((candidate) => candidate.id === INTEGRATION_CHECKOUT_NAME)
  if (!task) {
    return
  }
  return `refused: task ${task.file} uses the reserved id "${INTEGRATION_CHECKOUT_NAME}", which names the run's integration checkout; rename the task id before implementation`
}

/**
 * An admission refusal, recorded under the plan so its reason outlives the chat
 * session that reported it; a failed record write is appended to the refusal.
 */
async function recordedAdmissionRefusal(deps: FactoryDeps, message: string): Promise<string> {
  const note = await recordNote(() =>
    writeAttemptRecord(attemptRecordDirectory(deps.root, deps.plan.slug, "admissions"), {
      phase: "refused",
      reason: message,
    }),
  )
  return `${message}${note}`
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
  announceRoleModels(deps, roleDeps)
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
 * Requires a clean checkout on the configured base branch and completed plan dependencies.
 * The host owns commits, worktrees, and checkpoint writes; interrupted work is preserved.
 * Test seam: awaits {@link startFactory}'s admission and background outcome;
 * production (src/plugin.ts) calls {@link startFactory} directly. Returns a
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

/** Pinned role dependencies, or the refusal of a configured model the catalog lacks. */
type RoleModelResolution = AdmissionRefusal | { kind: "admitted"; roleDeps: FactoryDeps }

/** Roles whose unset model inherits the main-chat selection, in refusal-precedence order. */
const INHERITING_ROLES = ["orchestrator", "developer", "reviewer", "architect"] as const

/**
 * Catalog availability for model references, looking each distinct reference
 * up at most once; without a host lookup every reference counts as available.
 */
function catalogLookup(deps: FactoryDeps): (model: string) => Promise<boolean> {
  const lookup = deps.modelExists
  const results = new Map<string, Promise<boolean>>()
  return (model) => {
    if (!lookup) {
      return Promise.resolve(true)
    }
    let result = results.get(model)
    if (!result) {
      result = lookup(model, deps.root, deps.signal)
      results.set(model, result)
    }
    return result
  }
}

/**
 * Resolve all role models once, before any preflight work; unset roles inherit
 * a deliberate parent selection, never its work. A configured override missing
 * from the catalog is a returned refusal naming the factory.toml entry, checked
 * by {@link configuredModelIssue} in role order; every distinct reference is
 * looked up once.
 * @throws {Error} When an unset role must inherit but the main chat has no
 *   selected model, or that inherited model is unavailable.
 */
async function resolveRoleDependencies(deps: FactoryDeps): Promise<RoleModelResolution> {
  const configured = deps.config.models
  const available = catalogLookup(deps)
  const refusal = await configuredModelIssue(deps.root, deps.config, {
    grammar: deps.api.modelGrammar,
    modelExists: (model) => available(model),
  })
  if (refusal) {
    return unrepairable(refusal)
  }
  const models = await resolveRoleModels({
    api: deps.api,
    sessionId: deps.invokingSessionID,
    roles: INHERITING_ROLES,
    overrides: configured,
    available,
  })
  return {
    kind: "admitted",
    roleDeps: {
      ...deps,
      config: {
        ...deps.config,
        models: {
          ...configured,
          orchestrator: models.orchestrator,
          developer: models.developer,
          reviewer: models.reviewer,
          architect: models.architect,
        },
      },
    },
  }
}

/**
 * Run under the caller's lock from the checkpoint `saved` there (undefined for
 * a fresh run) and persist the failed phase before propagating lifecycle errors.
 */
async function runLockedFactory(deps: FactoryDeps, saved: Checkpoint | undefined): Promise<string> {
  const { root, plan, config, log } = deps
  if (await runStopRequested(deps)) {
    return stoppedBeforeStart(deps)
  }
  const { slug } = plan
  if (saved?.phase === "landed") {
    return `nothing to run: plan ${slug} is already landed`
  }
  const preserved = await preserveIntegrationEdits(root, plan, config, log)
  if (preserved) {
    log(
      `Preserved unaccepted interrupted integration edits at ${preserved}; fresh integration gates and independent review remain required`,
    )
  }
  const planBranch = planBranchName(slug)
  const integrationWorktree = integrationWorktreePath(root, slug)
  const checkpoint = await initializeCheckpoint(deps, saved, planBranch, integrationWorktree)
  try {
    return await runActiveFactory(deps, checkpoint, planBranch, integrationWorktree)
  } catch (error) {
    // The base already holds a landed plan; a late failure must never rewrite it as failed or stopped.
    if (checkpoint.phase === "landed") {
      throw error
    }
    if (await runStopRequested(deps)) {
      const cause = await persistStop(deps, checkpoint, concurrentFailure(error, deps.signal))
      return stoppedCheckpointReport(deps, checkpoint, cause)
    }
    const cause = await persistFailure(
      deps,
      checkpoint,
      `${errorMessage(error)}${lastIntegrationAction(checkpoint, errorMessage(error))}`,
    )
    let choice3: unknown
    if (cause === errorMessage(error)) {
      choice3 = error
    } else {
      choice3 = new Error(cause, { cause: error })
    }
    throw choice3
  }
}

/**
 * Name the stop observed after admission but before the locked run began
 * (for example while the local settings migration committed on the base):
 * a kill-switch marker or dashboard stop names its source, and only the
 * caller's own interruption keeps the plain {@link INTERRUPTED_BEFORE_START}
 * report, so its prefix is never repeated. No task or review work ran.
 */
function stoppedBeforeStart(deps: FactoryDeps): string {
  const reason: unknown = deps.signal?.reason
  if (
    deps.signal?.aborted &&
    reason instanceof Error &&
    reason.message === INTERRUPTED_BEFORE_START
  ) {
    return INTERRUPTED_BEFORE_START
  }
  return `stopped safely before starting: ${stopCause(deps)}`
}

/** Name the stop cause, landed tasks and last integration action after an interrupted run. */
function stoppedCheckpointReport(deps: FactoryDeps, checkpoint: Checkpoint, cause: string): string {
  const runnable = runnableTasks(deps.plan)
  const landed = landedCount(runnable, (task) => checkpoint.tasks[task.id]?.stage === "done")
  const progress = checkpoint.integration
  let attempted: string
  if (progress) {
    attempted = `; ${progress.rounds} integration round(s) attempted${lastIntegrationAction(checkpoint)}`
  } else {
    attempted = ""
  }
  return stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: `: ${landed}/${runnable.length} task(s) landed${attempted}`,
    cause,
    kept: "the plan is not landed",
    planBranch: checkpoint.planBranch,
  })
}

/**
 * Whether the local settings migration may commit on the base: only before a
 * run exists at all, with no checkpoint, no leftover plan branch and no
 * integration checkout. A resumed run must never add a base commit because
 * saved landings pin that base, and a leftover branch is judged against the
 * base a fresh checkpoint pins, so moving the base first would refuse the run
 * after an unrequested base commit. A skipped migration runs after landing.
 */
async function freshRunWithoutBranch(
  deps: FactoryDeps,
  saved: Checkpoint | undefined,
): Promise<boolean> {
  const { root, plan } = deps
  return !(
    saved !== undefined ||
    (await branchExists(root, planBranchName(plan.slug))) ||
    (await pathPresent(integrationWorktreePath(root, plan.slug)))
  )
}

/** Reuse only a `saved` checkpoint with matching run ownership and persist the new invoking session. */
async function initializeCheckpoint(
  deps: FactoryDeps,
  saved: Checkpoint | undefined,
  planBranch: string,
  integrationWorktree: string,
): Promise<Checkpoint> {
  const { root, plan, config, invokingSessionID } = deps
  // The base is read only for a fresh checkpoint; a resume keeps its pinned base.
  const checkpoint: Checkpoint = saved ?? {
    slug: plan.slug,
    planDir: plan.relPath,
    baseBranch: config.baseBranch,
    base: await branchHead(root, config.baseBranch),
    phase: "registered",
    planBranch,
    integrationWorktree,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    [INVOKING_SESSION_ID_KEY]: invokingSessionID,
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
  checkpoint.invokingSessionID = invokingSessionID
  checkpoint.stopReason = undefined
  checkpoint.failureReason = undefined
  // A fresh invocation gets a fresh no-progress and session-recovery budget,
  // while cumulative rounds still count toward the integration ceiling. A
  // failed run resumes only after a repair, so it starts a fresh campaign: its
  // round ceiling and amendment escalations restart, while the reviewed head
  // and open findings still let the next review close incrementally.
  if (checkpoint.integration) {
    checkpoint.integration.stalled = 0
    checkpoint.integration.sessionRecoveries = 0
    checkpoint.integration.reviewRecoveries = 0
    if (checkpoint.phase === "failed") {
      checkpoint.integration.rounds = 0
      checkpoint.integration.amendmentAttempts = 0
    }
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
  const activeDeps = {
    ...deps,
    plan: activePlan,
    recordTokens: tokenRecorder(checkpoint, "integrationTokens"),
  }
  await adoptCommittedLandings(activeDeps, checkpoint, integrationWorktree)
  const pool = createTaskPool(activePlan, checkpoint)
  // Serialize only host-owned plan-branch mutations; role children have independent turns.
  const serialized: LandingSerializer = createSerializer()
  const contract = { plan: activePlan }
  await runTaskWorkers(activeDeps, { pool, checkpoint, serialized, contract })
  // A task's plan amendment moved the approved contract the integration judges.
  return finalizeFactoryRun(
    { ...activeDeps, plan: contract.plan },
    {
      ...pool,
      checkpoint,
      serialized,
      planBranch,
      integrationWorktree,
    },
  )
}

/**
 * Landing commits a task's done record on the plan branch before saving its
 * checkpoint completion, so a crash between them leaves a landing the
 * checkpoint lacks. Under the run lock, before the task pool is built, every
 * task the checkpoint does not mark done is judged as in-run record repair
 * judges it ({@link committedTaskLanding}): a verified landing is adopted
 * into the checkpoint, saved once, and its checkout cleaned up as a normal
 * landing would, so the pool, the plan record and the checkpoint agree.
 * @throws {Error} When a committed done record names a landing that cannot be verified.
 */
async function adoptCommittedLandings(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<void> {
  const { root, plan, log } = deps
  const head = await revParse(integrationWorktree, "HEAD")
  const pending = plan.tasks.filter((task) => checkpoint.tasks[task.id]?.stage !== "done")
  // Read-only Git inspection, one task at a time so a large plan spawns no burst of processes.
  const landings = await mapSequentially(pending, async (task) => ({
    task,
    oid: await committedTaskLanding(
      { worktree: integrationWorktree, checkpoint, planDir: plan.relPath, head, judge: "repair" },
      task,
    ),
  }))
  const adopted = landings.flatMap(({ task, oid }) => {
    const entry = checkpoint.tasks[task.id]
    if (oid && entry) {
      return [{ task, entry, oid }]
    }
    return []
  })
  if (adopted.length === 0) {
    return
  }
  for (const { task, entry, oid } of adopted) {
    checkpoint.tasks[task.id] = { ...entry, stage: "done", landingOid: oid, finishedAt: Date.now() }
  }
  await saveCheckpoint(root, checkpoint)
  await forEachSequentially(adopted, async ({ task, oid }) => {
    log(
      `task ${task.id}: adopted landing ${shortOid(oid)} recorded on ${checkpoint.planBranch} before its checkpoint save`,
    )
    await cleanUpLandedTask(deps, { checkpoint, task })
  })
}

/**
 * Reuse the plan checkout or branch on resume; create them only if absent,
 * always forking from the checkpoint's pinned base OID, never the moving base
 * branch, so review diffs against that base contain only the run's own work.
 * @throws {Error} Before any task or review spend, when the plan branch must be
 * created but the base branch no longer points at the pinned base, or an
 * existing plan branch or attached plan checkout does not descend from that
 * base: landing requires that base, so the run needs stopped-run recovery
 * instead of paying for work that could only fail at landing.
 */
async function registerIntegrationWorktree(
  deps: FactoryDeps,
  planBranch: string,
  integrationWorktree: string,
  base: string,
): Promise<void> {
  const { root, config, log } = deps
  if (await pathPresent(integrationWorktree)) {
    // Only the plan branch may be resumed here; another branch or a detached
    // HEAD would receive landings and integration fixes outside the plan branch.
    await assertOwnedBranchCheckout({
      worktree: integrationWorktree,
      branch: planBranch,
      subject: "integration checkout",
      action: "resume the run",
    })
    // A plan branch rewritten off the pinned base could only fail at landing; refuse it now.
    if (!(await isAncestor(integrationWorktree, base, "HEAD"))) {
      throw new Error(
        `refused: integration checkout ${integrationWorktree} on ${planBranch} does not descend from the run's pinned base ${shortOid(base)}; stopped-run recovery is required before the run can continue`,
      )
    }
    log(`resumed: integration worktree for ${planBranch} already attached`)
    return
  }
  if (await branchExists(root, planBranch)) {
    // A leftover branch that is not built on the pinned base could only fail
    // at landing after every task was paid for; refuse it before any spend.
    if (!(await isAncestor(root, base, planBranch))) {
      throw new Error(
        `refused: existing plan branch ${planBranch} does not descend from the run's pinned base ${shortOid(base)}; stopped-run recovery is required before the run can continue`,
      )
    }
    await serializedWorktree(() =>
      gitOk(root, ["worktree", "add", integrationWorktree, planBranch]),
    )
    log(`resumed: attached integration worktree to existing ${planBranch}`)
    return
  }
  const current = await branchHead(root, config.baseBranch)
  if (current !== base) {
    throw new Error(
      `refused: ${config.baseBranch} moved from the run's saved base ${shortOid(base)} to ${shortOid(current)} before its plan branch ${planBranch} was created; the saved base moved, so stopped-run recovery is required before the run can continue`,
    )
  }
  await serializedWorktree(() =>
    gitOk(root, ["worktree", "add", "-b", planBranch, integrationWorktree, base]),
  )
  log(`registered: ${planBranch} off the pinned ${config.baseBranch} base ${shortOid(base)}`)
}

export type { FactoryDeps } from "./factoryContext.ts"
export type { AdmissionRefusal, FactoryStart }
export {
  ACTIVITY_WARNINGS_PREFIX,
  INTERRUPTED_BEFORE_START,
  LOCK_RELEASE_FAILED_PREFIX,
  runFactory,
  startFactory,
}
