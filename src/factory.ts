import { join } from "node:path"
import { clearAutoResumeMarker } from "./backgroundRun.ts"
import {
  acquireLock,
  integrationWorktreePath,
  loadCheckpoint,
  planBranchName,
  saveCheckpoint,
} from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  assertOwnedBranchCheckout,
  clearRunActivity,
  type FactoryDeps,
  IntegrationReviewStoppedError,
  type LandingSerializer,
  persistStop,
  repairFactoryPlanRecord,
  resolvedOrchestratorModel,
  resolvedRoleModel,
  runStopRequested,
  settled,
  stopCause,
} from "./factoryContext.ts"
import {
  finalizeFactoryRun,
  lastIntegrationAction,
  manualResumeAdvice,
  migrateLocalSettings,
} from "./factoryFinalize.ts"
import {
  configuredModelIssue,
  implementationPrecheck,
  implementationReadiness,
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
import { taskPacketRelPath } from "./planPaths.ts"
import { approvedPlanRef, repairedPlanDocument } from "./planRecord.ts"
import { preserveIntegrationEdits } from "./recover.ts"
import { verifiedCommittedLanding } from "./repair.ts"
import { parentAbortCause, type StopMonitor, startStopMonitor } from "./runControl.ts"
import { createSerializer, forEachSequentially, mapSequentially } from "./sequential.ts"
import {
  parseModelRef,
  roleMilestone,
  SessionInterruptedError,
  selectedSessionModel,
  takeActivityWarnings,
} from "./sessions.ts"
import { createTaskPool, runTaskWorkers } from "./taskPool.ts"
import { cleanUpLandedTask } from "./taskRun.ts"
import type { Checkpoint, Plan, Task } from "./types.ts"

/** Refusal for a run whose caller was interrupted before the run was admitted. */
export const INTERRUPTED_BEFORE_START =
  "stopped safely before starting: implementation was interrupted"

/**
 * Separator placed before the activity delivery warnings appended to a settled
 * run's report or failure; a {@link LOCK_RELEASE_FAILED_PREFIX} note may follow
 * the warnings, so a consumer splitting off trailing notes must split at
 * whichever of the two prefixes comes first.
 */
export const ACTIVITY_WARNINGS_PREFIX = "\nActivity delivery warning(s): "

/** Either a refusal returned before admission or a started run whose promise settles with its report. */
export type FactoryStart =
  | { kind: "refused"; message: string }
  | { kind: "started"; outcome: Promise<string> }

/** Make the resolved role models and a shared-reviewer blind spot visible before work starts. */
function announceRoleModels(deps: FactoryDeps, roleDeps: FactoryDeps): void {
  const orchestrator = resolvedOrchestratorModel(roleDeps)
  const developer = resolvedRoleModel(roleDeps.config, "developer")
  const reviewer = resolvedRoleModel(roleDeps.config, "reviewer")
  const architect = resolvedRoleModel(roleDeps.config, "architect")
  const sharedReviewModel = developer === reviewer
  ignoreRejection(
    roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Models: orchestrator ${orchestrator}; developer ${developer}; reviewer ${reviewer}; architect ${architect}.${sharedReviewModel ? " Developer and reviewer share one model; configure [models].reviewer for a stronger independent review on large plans." : ""}`,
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
export async function startFactory(deps: FactoryDeps): Promise<FactoryStart> {
  if (deps.signal?.aborted) {
    return { kind: "refused", message: INTERRUPTED_BEFORE_START }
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
    const admission = await admissionDecision(deps, monitor.controller.signal)
    if (admission.kind === "refused") {
      await abandonAdmission(deps, monitor, release)
      return admission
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
    const warnings = takeActivityWarnings(deps.api, deps.invokingSessionID)
    monitor.dispose()
    const releaseNote = await releaseSettledRun(deps, release)
    const suffix = `${warnings.length > 0 ? `${ACTIVITY_WARNINGS_PREFIX}${warnings.join("; ")}` : ""}${releaseNote}`
    if (!("error" in run)) return `${run.value}${suffix}`
    if (suffix === "") throw run.error
    throw new Error(`${errorMessage(run.error)}${suffix}`, { cause: run.error })
  })()
  return { kind: "started", outcome }
}

/** Separator placed before the note that a settled run could not release its lock. */
export const LOCK_RELEASE_FAILED_PREFIX = "\nRun lock release failed: "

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
  if (reserved !== undefined) return { kind: "refused", message: reserved }
  const structural = await structuralRefusal(deps)
  if (structural !== undefined) return { kind: "refused", message: structural }
  const resolution = await resolveRoleDependencies(deps)
  if (resolution.kind === "refused") return resolution
  const refusal = await beginPreflight({ ...deps, signal })
  if (signal.aborted) {
    return {
      kind: "refused",
      message: `stopped safely before admission: ${parentAbortCause(signal.reason)}`,
    }
  }
  if (refusal !== undefined) return { kind: "refused", message: refusal }
  return resolution
}

/** The cheap structural admission refusal or "nothing to run" message; a failed read refuses too. */
async function structuralRefusal(deps: FactoryDeps): Promise<string | undefined> {
  try {
    const precheck = await implementationPrecheck(deps.root, deps.plan, deps.config)
    return precheck.kind === "proceed" ? undefined : precheck.reason
  } catch (error) {
    return refusalFromError(error)
  }
}

/**
 * Refuse a plan whose task id names the integration checkout: task checkouts
 * live at `wt/<task id>` beside `wt/plan`, so such a task would resume in the
 * integration checkout and commit straight onto the plan branch.
 */
function reservedTaskIdRefusal(plan: Plan): string | undefined {
  const task = plan.tasks.find((candidate) => candidate.id === INTEGRATION_CHECKOUT_NAME)
  if (!task) return
  return `refused: task ${task.file} uses the reserved id "${INTEGRATION_CHECKOUT_NAME}", which names the run's integration checkout; rename the task id before implementation`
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
export async function runFactory(deps: FactoryDeps): Promise<string> {
  const start = await startFactory(deps)
  return start.kind === "refused" ? start.message : start.outcome
}

/** Pinned role dependencies, or the refusal of a configured model the catalog lacks. */
type RoleModelResolution =
  | { kind: "refused"; message: string }
  | { kind: "admitted"; roleDeps: FactoryDeps }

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
    if (!lookup) return Promise.resolve(true)
    let result = results.get(model)
    if (!result) {
      result = lookup(parseModelRef(model), deps.root)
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
  const refusal = await configuredModelIssue(deps.root, deps.config, (model) => available(model))
  if (refusal) {
    return { kind: "refused", message: refusal }
  }
  const inherited = await inheritedRoleModel(deps, configured, available)
  const models = {
    ...configured,
    developer: configured.developer ?? inherited,
    reviewer: configured.reviewer ?? inherited,
    architect: configured.architect ?? inherited,
  }
  return {
    kind: "admitted",
    roleDeps: {
      ...deps,
      orchestratorModel: configured.orchestrator ?? inherited,
      config: { ...deps.config, models },
    },
  }
}

/**
 * The main-chat selection that unset roles inherit, read only when some role
 * actually inherits it: a fully pinned configuration never consults the
 * invoking session, so a missing selection cannot refuse it, and it never
 * falls back to a catalog default because every role already has its model.
 * @throws {Error} When an inheriting role finds no main-chat selection or an unavailable one.
 */
async function inheritedRoleModel(
  deps: FactoryDeps,
  configured: FactoryDeps["config"]["models"],
  available: (model: string) => Promise<boolean>,
): Promise<string | undefined> {
  const inheriting = INHERITING_ROLES.find((role) => !configured[role])
  if (!inheriting) return undefined
  const inherited = await selectedSessionModel(deps.api, deps.invokingSessionID)
  if (!(await available(inherited))) {
    const override = inheriting === "orchestrator" ? "orchestrator override" : "role override"
    throw new Error(
      `refused: ${inheriting} model ${inherited} is unavailable; select an available main-chat model or ${override}`,
    )
  }
  return inherited
}

/**
 * Run the plan, saved-baseline and witness readiness checks; any failure becomes
 * a refusal before dispatch. Role models were already resolved against the
 * catalog by {@link resolveRoleDependencies}, so admission does not look them up
 * again. The state ignore-rule commit belongs to `migrateLocalSettings`, which
 * runs later and only for fresh runs.
 */
async function preflightFactory(deps: FactoryDeps): Promise<string | undefined> {
  const { root, plan, config, log } = deps
  try {
    return await implementationReadiness(root, plan, config, { log, signal: deps.signal })
  } catch (error) {
    return refusalFromError(error)
  }
}

/** Leading word of every admission refusal report. */
const REFUSED_PREFIX = "refused: "

/**
 * A thrown admission failure as one refusal report: an error that already
 * refuses keeps its own wording rather than gaining a second prefix.
 */
function refusalFromError(error: unknown): string {
  const message = errorMessage(error)
  return message.startsWith(REFUSED_PREFIX) ? message : `${REFUSED_PREFIX}${message}`
}

/**
 * Run under the caller's lock from the checkpoint `saved` there (undefined for
 * a fresh run) and persist the failed phase before propagating lifecycle errors.
 */
async function runLockedFactory(deps: FactoryDeps, saved: Checkpoint | undefined): Promise<string> {
  const { root, plan, config, log } = deps
  if (await runStopRequested(deps)) return stoppedBeforeStart(deps)
  const slug = plan.slug
  if (saved?.phase === "landed") {
    return `nothing to run: plan ${slug} is already landed`
  }
  const preserved = await preserveIntegrationEdits(root, plan, config, log)
  if (preserved)
    log(
      `Preserved unaccepted interrupted integration edits at ${preserved}; fresh integration gates and independent review remain required`,
    )
  const planBranch = planBranchName(slug)
  const integrationWorktree = integrationWorktreePath(root, slug)
  const checkpoint = await initializeCheckpoint(deps, saved, planBranch, integrationWorktree)
  try {
    return await runActiveFactory(deps, checkpoint, planBranch, integrationWorktree)
  } catch (error) {
    // The base already holds a landed plan; a late failure must never rewrite it as failed or stopped.
    if (checkpoint.phase === "landed") throw error
    if (await runStopRequested(deps)) {
      await persistStop(deps, checkpoint, concurrentFailure(error, deps.signal))
      return stoppedCheckpointReport(deps, checkpoint)
    }
    const cause = `${errorMessage(error)}${lastIntegrationAction(checkpoint, errorMessage(error))}`
    checkpoint.phase = "failed"
    checkpoint.failureReason = cause
    await saveCheckpoint(root, checkpoint)
    throw cause === errorMessage(error) ? error : new Error(cause, { cause: error })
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
  )
    return INTERRUPTED_BEFORE_START
  return `stopped safely before starting: ${stopCause(deps)}`
}

/**
 * Whether an error is purely the stop's own fallout: the run signal's reason,
 * an abort, an interrupted session turn or a stopped integration review
 * anywhere in its cause chain, or a non-empty aggregate (such as the worker
 * pool's) whose every member is fallout. One memo is shared across the whole
 * walk: an error repeated in an aggregate keeps its verdict, and an error
 * reached again while still being classified (a cycle) counts as no fallout.
 */
function isStopFallout(
  error: unknown,
  signal: AbortSignal | undefined,
  memo: Map<unknown, boolean> = new Map(),
): boolean {
  if (error === undefined || error === null) return false
  const known = memo.get(error)
  if (known !== undefined) return known
  memo.set(error, false)
  const fallout =
    (signal?.aborted === true && error === signal.reason) ||
    (error as { name?: unknown }).name === "AbortError" ||
    error instanceof SessionInterruptedError ||
    error instanceof IntegrationReviewStoppedError ||
    (error instanceof AggregateError && error.errors.length > 0
      ? error.errors.every((member) => isStopFallout(member, signal, memo))
      : error instanceof Error && isStopFallout(error.cause, signal, memo))
  memo.set(error, fallout)
  return fallout
}

/** Separator the factory places between a stop cause and a concurrent-failure suffix. */
export const STOP_CAUSE_SUFFIX_SEPARATOR = "; "

/**
 * Suffix naming a real failure that coincided with a stop, or nothing when the
 * error is the stop's own fallout ({@link isStopFallout}); a single real
 * failure inside a mixed aggregate is still reported.
 */
function concurrentFailure(error: unknown, signal: AbortSignal | undefined): string {
  return isStopFallout(error, signal)
    ? ""
    : `${STOP_CAUSE_SUFFIX_SEPARATOR}concurrent failure: ${errorMessage(error)}`
}

/** Name the stop cause, landed tasks and last integration action after an interrupted run. */
function stoppedCheckpointReport(deps: FactoryDeps, checkpoint: Checkpoint): string {
  const runnable = deps.plan.tasks.filter((task) => !task.gated)
  const landed = runnable.filter((task) => checkpoint.tasks[task.id]?.stage === "done").length
  const progress = checkpoint.integration
  const attempted = progress
    ? `; ${progress.rounds} integration round(s) attempted${lastIntegrationAction(checkpoint)}`
    : ""
  return `stopped safely: ${landed}/${runnable.length} task(s) landed${attempted}; reason: ${checkpoint.stopReason}; the plan is not landed — the plan branch ${checkpoint.planBranch} is preserved; ${manualResumeAdvice(deps.plan.slug)}`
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
  await adoptCommittedLandings(deps, checkpoint, integrationWorktree)
  const pool = createTaskPool(activePlan, checkpoint)
  // Serialize only host-owned plan-branch mutations; role children have independent turns.
  const serialized: LandingSerializer = createSerializer()
  await runTaskWorkers(deps, { pool, checkpoint, serialized })
  return finalizeFactoryRun(deps, {
    ...pool,
    checkpoint,
    serialized,
    planBranch,
    integrationWorktree,
  })
}

/**
 * Landing commits a task's done record on the plan branch before saving its
 * checkpoint completion, so a crash between them leaves a landing the
 * checkpoint lacks. Under the run lock, before the task pool is built, every
 * task the checkpoint does not mark done is judged as in-run record repair
 * judges it ({@link verifiedCommittedLanding}): a verified landing is adopted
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
      { worktree: integrationWorktree, checkpoint, plan, head },
      task,
    ),
  }))
  const adopted = landings.flatMap(({ task, oid }) => {
    const entry = checkpoint.tasks[task.id]
    return oid && entry ? [{ task, entry, oid }] : []
  })
  if (adopted.length === 0) return
  for (const { task, entry, oid } of adopted) {
    checkpoint.tasks[task.id] = { ...entry, stage: "done", landingOid: oid }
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
 * The verified landing a task's committed packet at `head` claims beyond its
 * approved revision, or `undefined` when it makes no new done claim.
 * @throws {Error} When the claimed landing cannot be verified.
 */
async function committedTaskLanding(
  context: { worktree: string; checkpoint: Checkpoint; plan: Plan; head: string },
  task: Task,
): Promise<string | undefined> {
  const { worktree, checkpoint, plan, head } = context
  const path = `${plan.relPath}/${taskPacketRelPath(task.file)}`
  if (!(await gitOk(worktree, ["ls-tree", head, "--", path])).trim()) return
  const approved = await gitOk(worktree, ["show", `${approvedPlanRef(checkpoint)}:${path}`])
  const current = await gitOk(worktree, ["show", `${head}:${path}`])
  return verifiedCommittedLanding({
    worktree,
    id: task.id,
    approved,
    text: repairedPlanDocument(path, approved, current, plan.relPath),
    head,
    branch: checkpoint.tasks[task.id]?.branch,
    judge: "repair",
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
