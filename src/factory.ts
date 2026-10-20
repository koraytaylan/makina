import { createHash } from "node:crypto"
import { lstat, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { clearAutoResumeMarker } from "./backgroundRun.ts"
import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import {
  acquireLock,
  clearStopRequest,
  ensureGitignore,
  LockHeldError,
  loadCheckpoint,
  runLockIsLive,
  saveCheckpoint,
  slugDir,
  stopRequested,
  taskState,
} from "./checkpoint.ts"
import { parseDeveloperReport } from "./developerReport.ts"
import { errorMessage } from "./errorMessage.ts"
import { implementationReadiness } from "./feasibility.ts"
import { type GateProgress, type GateResult, gateBlocker, runGates } from "./gates.ts"
import {
  branchExists,
  commitAll,
  currentBranch,
  diffOmittingLockfiles,
  git,
  gitOk,
  mergeBranch,
  revParse,
  serializedWorktree,
  statusClean,
} from "./git.ts"
import {
  assertIntegrationPacket,
  boundedIntegrationFix,
  boundedIntegrationReview,
  type IntegrationDecision,
  type IntegrationReviewProgress,
  type IntegrationReviewRequest,
  integrationReceiptInstructions,
  MAX_INTEGRATION_PACKET_BYTES,
  parseIntegrationDecision,
} from "./integrationReview.ts"
import { isolatedCheckout } from "./lifecycle.ts"
import { ignoreRejection, noop } from "./noop.ts"
import { loadPlan, withFrontmatter } from "./plan.ts"
import { architectTaskChecks, integrationChecks, taskChecks } from "./planChecks.ts"
import { approvedPlanRef, planRecordIntegrityIssues, restorePlanRecord } from "./planRecord.ts"
import {
  clearFactoryActivity,
  type FactoryActivity,
  formatDuration,
  formatRemaining,
  writeFactoryActivity,
} from "./progress.ts"
import {
  architectTakeoverPacket,
  collectInstructionFiles,
  developBriefPacket,
  developerFailurePacket,
  type InstructionFiles,
  instructionBlock,
  integrationBriefPacket,
  integrationFinalReviewPacket,
  integrationFixPacket,
  planAmendmentPacket,
  resolveConflictPacket,
  reviewBriefPacket,
  verdictRetryPacket,
} from "./prompts.ts"
import { preserveIntegrationEdits } from "./recover.ts"
import { repairRunPlanRecord } from "./repair.ts"
import { taskReviewDiff } from "./reviewDiff.ts"
import { DASHBOARD_STOP_REASON, type StopMonitor, startStopMonitor } from "./runControl.ts"
import {
  finishRoleSession,
  isSessionLostError,
  parseModelRef,
  promptAndExtract,
  roleMilestone,
  type SessionApi,
  SessionInterruptedError,
  SessionLostError,
  SessionNoReplyError,
  SessionTurnError,
  type SpawnOptions,
  selectedSessionModel,
  spawnSession,
  TransientError,
  takeActivityWarnings,
  taskRoleApi,
} from "./sessions.ts"
import { ROLLUP_COMPLETE, recordPlanRun, recordRollupRow, writeStatusMarker } from "./status.ts"
import {
  driveTaskOrchestrator,
  finishTaskOrchestrator,
  orchestratorStage,
  TASK_INSTRUCTIONS_LIMIT,
  type TaskDriver,
  type TaskOrchestrator,
  type TaskProgress,
} from "./taskOrchestrator.ts"
import type {
  Checkpoint,
  DeveloperFailure,
  FactoryConfig,
  Finding,
  Gate,
  Plan,
  Task,
  TaskCheckpoint,
  Verdict,
} from "./types.ts"
import { parseVerdict } from "./verdict.ts"
import { architectVerificationRules } from "./verification.ts"

/**
 * Plan-branch landing attempts one task may spend, persisted as `mergeAttempts`
 * so the budget survives checkpoint resumes; only an explicit retry of a
 * failed task re-arms it.
 */
const MAX_MERGE_ATTEMPTS = 9
/** Productive integration rounds beyond the configured no-progress cap remain bounded by this factor. */
const INTEGRATION_ROUND_CEILING_FACTOR = 4
/**
 * Git's opening and closing conflict-marker lines. A bare `=======` line is
 * not matched on its own, because it is also a valid setext or reST heading
 * underline in a correctly resolved file.
 */
const CONFLICT_MARKER_PATTERN = /^(?:<{7}|>{7})(?: |\r?$)/mu
/** Git's binary heuristic: a NUL byte within this many leading bytes marks content as binary. */
const BINARY_SNIFF_BYTES = 8000
/** Role summaries share the task coordinator's instruction bound. */
const MAX_ROLE_SUMMARY_CHARACTERS = TASK_INSTRUCTIONS_LIMIT
/** A finding's trailing `:12`, `:12:4` or `:12-20` locator, so findings group by file. */
const FINDING_LOCATOR_PATTERN = /:\d+(?:[-:]\d+)*$/u
const WHITESPACE_RUN_PATTERN = /\s+/gu
/**
 * Task-level budget of fresh-session restarts for lost or silent role sessions
 * and coordinators: it accumulates across stages and survives checkpoint
 * resumes (persisted as `transientRetries`), and only an explicit retry of a
 * failed task resets it. A lost host session is not a code failure.
 */
const MAX_ROLE_SESSION_RECOVERIES = 3
/** Long integration gate sweeps and reviews report progress often enough to look alive without flooding the chat. */
const INTEGRATION_MILESTONE_INTERVAL_MS = 30_000
/** A review round without a valid verdict retries itself here before failing closed. */
const MAX_REVIEW_RECOVERIES = 2
/** Prior findings are verification context, not a second full evidence transcript. */
const PRIOR_FINDING_NOTE_LIMIT = 1000
/** One architect cannot reliably clear an unbounded finding list in a single turn. */
const MAX_FINDINGS_PER_FIX_PASS = 8

/** Failed proof recorded when task gates leave project-file changes behind in their checkout. */
const GATE_MUTATION_OUTPUT =
  "Task gates changed project files in the checkout; gates must not modify the code they prove, so this proof is invalid. Keep formatters and generators out of task gates, or commit their output as implementation work."
const GATE_MUTATION_RESULT: GateResult = {
  passed: false,
  output: GATE_MUTATION_OUTPUT,
  fingerprint: createHash("sha256").update(GATE_MUTATION_OUTPUT).digest("hex"),
}

/** Gitignored local factory settings, which must never ride along in a landing commit. */
const LOCAL_FACTORY_SETTINGS_PATH = ".makina/factory.toml"

/** One owner-authorized amendment escalation per run; a second protected-record finding fails closed. */
const MAX_PLAN_AMENDMENT_ATTEMPTS = 1

/** The plan owner's read-only authorization record, relative to the plan directory. */
const AUTHORIZATION_RECORD = "AUTHORIZATION.md"

/** Host states that require a fresh role conversation rather than another turn on the dead one. */
function isRecoverableRoleSession(error: unknown): boolean {
  return error instanceof SessionLostError || error instanceof SessionNoReplyError
}

/** Returned by a {@link repeatSequentially} step to request another ordered attempt. */
const REPEAT: unique symbol = Symbol("repeat")

/**
 * Run `step` with attempt numbers 0, 1, 2, … until it settles with a value
 * other than {@link REPEAT}. Each attempt starts only after the previous one
 * settled, so host work that must observe its predecessor (persisted
 * checkpoints, replacement sessions, stop rechecks) stays strictly ordered;
 * bounding the attempts is the step's responsibility.
 */
async function repeatSequentially<T>(
  step: (attempt: number) => Promise<T | typeof REPEAT>,
  attempt = 0,
): Promise<T> {
  const result = await step(attempt)
  if (result === REPEAT) return repeatSequentially(step, attempt + 1)
  return result
}

/** Visit `items` in order, starting each visit only after the previous one settled. */
function forEachSequentially<T>(
  items: readonly T[],
  visit: (item: T, index: number) => Promise<void>,
): Promise<void> {
  return items.reduce<Promise<void>>(
    (previous, item, index) => previous.then(() => visit(item, index)),
    Promise.resolve(),
  )
}

/**
 * Developer and reviewer tool rules: raw shell is denied entirely, so git
 * history stays host-owned and configured lightweight checks reach the host
 * only through `makina_verify`; role subagents never spawn further subagents
 * or start nested implementation runs.
 */
const ROLE_TOOL_RULES = [
  { action: "shell", resource: "*", effect: "deny" },
  { action: "makina_verify", resource: "*", effect: "allow" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "makina_implement", resource: "*", effect: "deny" },
  { action: "makina_task", resource: "*", effect: "deny" },
]

/**
 * The plan record is host-owned: during a run no role subagent may edit any
 * file under the plan directory — PLAN.md, ARCHITECTURE.md, STATUS.md, or a
 * task packet. Only the factory writes status and merged_as, through its own
 * filesystem calls rather than the agent permission surface. Both the
 * repository-relative and any-prefix forms are denied so the rule matches
 * whether the edit resource is reported relative to the session directory or
 * absolute.
 */
function planRecordRules(plan: Plan): Array<{ action: string; resource: string; effect: string }> {
  return [
    { action: "edit", resource: `${plan.relPath}/**`, effect: "deny" },
    { action: "edit", resource: `**/${plan.relPath}/**`, effect: "deny" },
  ]
}

/** Developers build, but never edit the plan record and never write git history. */
function developerRules(plan: Plan): Array<{ action: string; resource: string; effect: string }> {
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...["read", "grep", "glob", "edit", "execute", "external_directory"].map((action) => ({
      action,
      resource: "*",
      effect: "allow",
    })),
    ...ROLE_TOOL_RULES,
    ...planRecordRules(plan),
  ]
}

/** Reviewers judge but never build: all edits denied, on top of the developer denials. */
function reviewerRules(plan: Plan): Array<{ action: string; resource: string; effect: string }> {
  return [...developerRules(plan), { action: "edit", resource: "*", effect: "deny" }]
}

/** Host capabilities and validated inputs for a run rooted on the configured base branch. */
export interface FactoryDeps {
  api: SessionApi
  root: string
  plan: Plan
  config: FactoryConfig
  /** Delivery stamped on every factory turn — the command's own delivery. */
  delivery?: "steer" | "queue"
  invokingSessionID: string
  /** Resolved main-chat model; task coordinators never inherit a role override. */
  orchestratorModel?: string
  /** Present only in the host-owned execution context of one task. */
  taskOrchestrator?: TaskOrchestrator
  /** Cancellation of the currently executing task-orchestrator tool. */
  taskSignal?: AbortSignal
  /** Run cancellation: dashboard stop, plugin unload, or caller interruption. */
  signal?: AbortSignal
  /** Track every spawned role session so a stop can interrupt it through the host. */
  trackSession?: (sessionId: string) => void
  untrackSession?: (sessionId: string) => void
  log: (message: string) => void
  /**
   * Reports whether a model is available to this opencode instance in the
   * given directory. When provided, every configured role model is checked
   * against it at run start so a wrong id refuses the run instead of letting
   * opencode silently substitute an arbitrary model from the catalog.
   */
  modelExists?: (
    ref: { providerID: string; id: string; variant?: string },
    directory: string,
  ) => Promise<boolean>
}

/** Task-level success or failure returned to the scheduler with a reportable explanation. */
interface TaskOutcome {
  task: Task
  ok: boolean
  detail: string
  /** A run stop interrupted the task; it is resumable at its persisted stage, not failed. */
  stopped?: boolean
}

/** Shared worker state; tasks are removed from the queue synchronously before execution begins. */
interface TaskPoolState {
  statuses: Map<string, string>
  runnable: Task[]
  skipped: string[]
  failed: string[]
  queue: Task[]
  active: number
  wakeups: Array<() => void>
}

/** Serialize host-owned plan-branch mutations behind one per-run landing chain. */
type LandingSerializer = <T>(fn: () => Promise<T>) => Promise<T>

/** Shared worker-pool state each task worker claims from. */
interface TaskPoolContext {
  pool: TaskPoolState
  checkpoint: Checkpoint
  serialized: LandingSerializer
}

/** The checkpoint, task and landing chain one task landing or conflict replay mutates. */
interface TaskLandingOptions {
  checkpoint: Checkpoint
  task: Task
  serialized: LandingSerializer
}

/**
 * Inputs of one scheduled task run before its worktree context is prepared,
 * and of its landing, whose conflict replay records outcomes in the same
 * pool-wide task statuses.
 */
interface TaskRunOptions extends TaskLandingOptions {
  statuses: Map<string, string>
}

/** Completed worker-pool state and serialization hooks carried into integration and landing. */
interface FactoryExecutionState extends TaskPoolState {
  checkpoint: Checkpoint
  serialized: LandingSerializer
  planBranch: string
  integrationWorktree: string
}

/** Mutable lifecycle context for one owned task worktree and its optional developer session. */
interface TaskRunContext {
  deps: FactoryDeps
  checkpoint: Checkpoint
  task: Task
  statuses: Map<string, string>
  serialized: LandingSerializer
  tstate: ReturnType<typeof taskState>
  worktree: string
  taskBranch: string
  developerSessionId?: string
  developed: boolean
  instructions: InstructionFiles
  gatesOutput?: string
}

function pathPresent(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}

async function writeTaskStatus(
  workdir: string,
  plan: Plan,
  task: Task,
  updates: Record<string, string>,
): Promise<void> {
  const path = join(workdir, plan.relPath, "tasks", `${task.file}.md`)
  const text = await readFile(path, "utf8")
  await writeFile(path, withFrontmatter(text, updates))
}

/** Either a refusal returned before admission or a started run whose promise settles with its report. */
export type FactoryStart =
  | { kind: "refused"; message: string }
  | { kind: "started"; outcome: Promise<string> }

/** Stop tracking local factory settings while preserving the user's working copy. */
async function untrackFactorySettings(root: string): Promise<boolean> {
  const tracked = await git(root, ["ls-files", "--error-unmatch", "--", ".makina/factory.toml"])
  if (tracked.code !== 0) return false
  await gitOk(root, ["rm", "--cached", "-f", "--", ".makina/factory.toml"])
  return true
}

/**
 * Ignore local settings and untrack a committed copy without moving the base of
 * an existing run; callers use it only before a run creates its branch or after
 * landing, so a saved checkpoint never becomes stale.
 */
async function migrateLocalSettings(root: string): Promise<void> {
  const ignoreChanged = await ensureGitignore(root)
  const untracked = await untrackFactorySettings(root)
  if (!(ignoreChanged || untracked)) return
  await gitOk(root, ["add", "--", ".gitignore"])
  if (await pathPresent(join(root, ".makina", ".gitignore"))) {
    await gitOk(root, ["add", "--", ".makina/.gitignore"])
  }
  await gitOk(root, ["commit", "-m", "chore: ignore makina factory settings"])
}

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

/** Spawn a role session and register it for immediate host interruption on stop. */
async function spawnTrackedSession(deps: FactoryDeps, options: SpawnOptions): Promise<string> {
  const id = await spawnSession(deps.api, options)
  deps.trackSession?.(id)
  return id
}

/** Finish and unregister a role session after its host turn is cancelled. */
async function finishTrackedSession(
  deps: FactoryDeps,
  parentId: string,
  sessionId: string,
): Promise<void> {
  try {
    await finishRoleSession(deps.api, parentId, sessionId)
  } finally {
    deps.untrackSession?.(sessionId)
  }
}

/** The caller-supplied fields of one activity snapshot; the clock fields are stamped on build. */
type ActivityInput = Omit<FactoryActivity, "updatedAt" | "lastProgressAt">

/** Build one activity snapshot with a consistent clock. */
function factoryActivity(input: ActivityInput): FactoryActivity {
  const now = Date.now()
  return { ...input, updatedAt: now, lastProgressAt: now }
}

/** Replace this plan's activity snapshot with a freshly stamped one. */
function publishActivity(deps: FactoryDeps, input: ActivityInput): Promise<void> {
  return writeFactoryActivity(deps.root, deps.plan.slug, factoryActivity(input))
}

/** Minor observations are recorded follow-ups; blockers and majors must be fixed. */
function blockingFindings(findings: Finding[]): Finding[] {
  return findings.filter((finding) => finding.severity !== "minor")
}

/** Bound prior-finding prose before carrying it into the next delta packet. */
function compactFindings(findings: Finding[]): Finding[] {
  return findings.map((finding) =>
    finding.note && finding.note.length > PRIOR_FINDING_NOTE_LIMIT
      ? { ...finding, note: `${finding.note.slice(0, PRIOR_FINDING_NOTE_LIMIT)}…` }
      : finding,
  )
}

function runStopRequested(deps: FactoryDeps): Promise<boolean> {
  if (deps.signal?.aborted) return Promise.resolve(true)
  return stopRequested(deps.root, deps.plan.slug)
}

/** Name the actual stop source so a report never says only that the run stopped. */
function stopCause(deps: FactoryDeps): string {
  if (deps.signal?.aborted) {
    const reason = deps.signal.reason
    if (reason instanceof Error && reason.message === DASHBOARD_STOP_REASON) {
      return reason.message
    }
    if (reason instanceof Error && reason.message) return `interrupted: ${reason.message}`
    if (typeof reason === "string" && reason.trim() !== "") return `interrupted: ${reason}`
    return "interrupted by the host or tool"
  }
  return DASHBOARD_STOP_REASON
}

/**
 * The run's pinned model for one role. {@link resolveRoleDependencies} pins
 * every role before dispatch, so an absent model is a host invariant breach
 * that fails closed rather than letting the catalog default substitute one.
 * @throws {Error} When the role model was never resolved.
 */
function resolvedRoleModel(
  config: FactoryConfig,
  role: "developer" | "reviewer" | "architect",
): string {
  const model = config.models[role]
  if (!model) {
    throw new Error(
      `refused: the ${role} model was not resolved before dispatch; a role never falls back to a catalog default`,
    )
  }
  return model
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

/** Suffix naming the last recorded integration action, or nothing when integration never acted. */
function lastIntegrationAction(checkpoint: Checkpoint): string {
  const last = checkpoint.integration?.lastDetail
  return last ? `; last action: ${last}` : ""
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

async function finalizeFactoryRun(
  deps: FactoryDeps,
  state: FactoryExecutionState,
): Promise<string> {
  const taskResult = await taskPoolResult(deps, state)
  if (taskResult !== undefined) {
    return taskResult
  }
  return integrateAndLand(deps, state)
}

/** Resolve stop or failure before integration; no unfinished task may be treated as completed. */
async function taskPoolResult(
  deps: FactoryDeps,
  state: FactoryExecutionState,
): Promise<string | undefined> {
  const { root, plan, log } = deps
  const { checkpoint, planBranch, runnable, statuses, failed } = state
  if (await runStopRequested(deps)) {
    const cause = stopCause(deps)
    checkpoint.phase = "stopped"
    checkpoint.stopReason = cause
    await saveCheckpoint(root, checkpoint)
    const landed = runnable.filter((task) => statuses.get(task.id) === "done").length
    log(
      `factory ${plan.slug}: stopped before integration (${landed}/${runnable.length} landed); in-flight role work was interrupted; reason: ${cause}`,
    )
    return `stopped safely: ${landed}/${runnable.length} task(s) landed; reason: ${cause}; in-flight role work was interrupted and only landed tasks are kept on the plan branch ${planBranch}, which is preserved — resume with /makina-implement ${plan.slug}`
  }
  const unfinished = runnable.filter((task) => statuses.get(task.id) !== "done")
  if (failed.length === 0 && unfinished.length === 0) {
    return undefined
  }
  checkpoint.phase = "failed"
  checkpoint.failureReason =
    failed.length > 0
      ? `task(s) ${failed.join(", ")} did not complete`
      : `unfinished task(s) ${unfinished.map((task) => task.id).join(", ")} are blocked`
  await saveCheckpoint(root, checkpoint)
  if (failed.length === 0) {
    return `failed: unfinished task(s) ${unfinished.map((task) => task.id).join(", ")} have no runnable dependencies — refusing to complete ${plan.slug}`
  }
  const blocked = runnable
    .filter((task) => statuses.get(task.id) !== "done" && !failed.includes(task.id))
    .map((task) => task.id)
  const reasons = failed.flatMap((id) => {
    const reason = checkpoint.tasks[id]?.failureReason
    return reason ? [`${id}: ${reason}`] : []
  })
  return `failed: task(s) ${failed.join(", ")} did not complete${blocked.length > 0 ? `; task(s) ${blocked.join(", ")} were blocked by them` : ""} — the plan branch ${planBranch} keeps every landed task; resolve the blocker before rerunning /makina-implement to retry the failed ones${reasons.length > 0 ? `\n${reasons.join("\n")}` : ""}`
}

/** Require integration acceptance and plan-record integrity before recording and landing completion. */
async function integrateAndLand(deps: FactoryDeps, state: FactoryExecutionState): Promise<string> {
  const { root, plan, config, log } = deps
  const { checkpoint, planBranch, integrationWorktree } = state
  const stopBeforeReview = await stopBeforeIntegration(deps, checkpoint, planBranch)
  if (stopBeforeReview) {
    return stopBeforeReview
  }
  const integration = await integrationReview(deps, checkpoint, integrationWorktree)
  const stopAfterReview = await stopAfterIntegration(deps, checkpoint, planBranch)
  if (stopAfterReview) {
    return stopAfterReview
  }
  if (!integration.ok) {
    const detail = `${integration.detail}${lastIntegrationAction(checkpoint)}`
    checkpoint.phase = "failed"
    checkpoint.failureReason = detail
    await saveCheckpoint(root, checkpoint)
    return `failed: integration review did not close (${detail}) — the plan branch ${planBranch} is not landed; every task stays landed; resolve the reported blocker before rerunning /makina-implement to retry only this stage`
  }
  log(
    `Factory ${plan.slug}: integration review accepted; landing the plan on ${config.baseBranch}.`,
  )
  const recordIssue = await planRecordIssue(plan, checkpoint, integrationWorktree)
  if (recordIssue) {
    checkpoint.phase = "failed"
    checkpoint.failureReason = recordIssue
    await saveCheckpoint(root, checkpoint)
    return `failed: ${recordIssue}`
  }
  await assertLandingBase(deps, checkpoint)
  await recordPlanCompletion(deps, state, integration)
  return landCompletedPlan(deps, state, integration)
}

async function stopBeforeIntegration(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
): Promise<string | undefined> {
  const { root, plan } = deps
  if (!(await runStopRequested(deps))) {
    checkpoint.phase = "integrating"
    await saveCheckpoint(root, checkpoint)
    const gates = integrationChecks(plan, deps.config)
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Plan ${plan.slug}: all runnable tasks are landed; running ${gates.length} approved integration gate${gates.length === 1 ? "" : "s"} before independent review. This is host work, so review subagents appear only after the gates finish.`,
      { stage: "integrating" },
    )
    deps.log(
      `Factory ${plan.slug}: all runnable tasks landed; starting integration gates and review.`,
    )
    return undefined
  }
  const cause = stopCause(deps)
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(root, checkpoint)
  return `stopped safely before integration review; reason: ${cause}; the plan is not landed and every task stays landed — the plan branch ${planBranch} is preserved; resume with /makina-implement ${plan.slug}`
}

async function stopAfterIntegration(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
): Promise<string | undefined> {
  const { root, plan } = deps
  if (!(await runStopRequested(deps))) {
    return undefined
  }
  const cause = stopCause(deps)
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(root, checkpoint)
  const attempted = `${checkpoint.integration?.rounds ?? 0} round(s) attempted`
  return `stopped safely after integration review (${attempted}${lastIntegrationAction(checkpoint)}); reason: ${cause}; the plan is not landed and every task stays landed — the plan branch ${planBranch} is preserved; resume with /makina-implement ${plan.slug}`
}

/** Describe plan-record drift since approval as a bare cause; callers add the failure prefix. */
async function planRecordIssue(
  plan: Plan,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<string | undefined> {
  const issues = await planRecordIntegrityIssues(
    integrationWorktree,
    plan.relPath,
    approvedPlanRef(checkpoint),
    "HEAD",
  )
  return issues.length === 0
    ? undefined
    : `the plan record ${plan.relPath} changed during the run — ${issues.join("; ")} — refusing to land ${plan.slug}; the plan branch ${checkpoint.planBranch} is preserved`
}

/** Repair once at a verification boundary; changed documents invalidate earlier acceptance. */
async function repairFactoryPlanRecord(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  worktree: string,
): Promise<boolean> {
  try {
    const repair = await repairRunPlanRecord(worktree, deps.plan, checkpoint)
    if (repair.changes.length === 0) return false
    deps.log(
      `Factory ${deps.plan.slug}: repaired plan record (${repair.changes.join("; ")})${repair.commit ? ` as ${repair.commit.slice(0, 10)}` : ""}; continuing with fresh verification.`,
    )
    return true
  } catch (error) {
    throw new Error(
      `failed: automatic plan-record repair failed: ${errorMessage(error)} — the plan branch ${checkpoint.planBranch} is preserved`,
      { cause: error },
    )
  }
}

/** Commit host-owned completion records on the plan branch before the base-branch landing. */
async function recordPlanCompletion(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  integration: IntegrationAcceptance,
): Promise<void> {
  const { plan, log } = deps
  const { integrationWorktree, runnable, skipped } = state
  const followUps = followUpEntries(integration.followUps)
  await restorePlanRecord(integrationWorktree, plan.relPath)
  await recordPlanRun(
    join(integrationWorktree, plan.relPath),
    `completed ${runnable.length}/${runnable.length}${skipped.length > 0 ? `, ${skipped.length} gated skipped` : ""}; integration rounds ${integration.rounds}${followUps.length > 0 ? `; follow-ups (${followUps.length} minor integration finding(s)): ${followUps.join("; ")}` : ""}`,
  )
  await writeStatusMarker(join(integrationWorktree, plan.relPath, "STATUS.md"), "completed")
  await writeStatusMarker(join(integrationWorktree, plan.relPath, "PLAN.md"), "completed")
  await recordRollupRow(
    integrationWorktree,
    plan.slug,
    ROLLUP_COMPLETE,
    `${runnable.length}/${runnable.length}`,
  )
  log("updated the docs/plans/STATUS.md roll-up row on the plan branch")
  await commitAll(integrationWorktree, `chore: record completion of ${plan.slug}`)
}

/** A long implementation must never discard user edits or land against a different base checkout. */
async function assertLandingBase(deps: FactoryDeps, checkpoint: Checkpoint): Promise<void> {
  if (
    (await currentBranch(deps.root)) !== deps.config.baseBranch ||
    (await revParse(deps.root, "HEAD")) !== checkpoint.base ||
    !(await statusClean(deps.root))
  ) {
    throw new Error(
      "Base checkout changed during implementation; preserving user work and the unlanded plan branch",
    )
  }
}

/** Land the completed plan, remove its integration checkout, then persist the landed phase. */
async function landCompletedPlan(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  integration: IntegrationAcceptance,
): Promise<string> {
  const { root, plan, config } = deps
  const { checkpoint, planBranch, integrationWorktree, runnable, skipped, statuses } = state
  const landingStarted = Date.now()
  await publishActivity(deps, {
    stage: "landing",
    label: "landing plan",
    completed: 0,
    total: 1,
    startedAt: landingStarted,
  })
  const taskLines = plan.tasks
    .filter((task) => !task.gated && statuses.get(task.id) === "done")
    .map((task) => formatLandedTask(task, checkpoint))
    .join("\n")
  await assertLandingBase(deps, checkpoint)
  await mergePlan({
    root,
    strategy: config.landStrategy,
    gates: integrationChecks(plan, config),
    planBranch,
    plan,
    runnable,
    skipped,
    integration,
    taskLines,
  })
  const landed = await revParse(root, "HEAD")
  await serializedWorktree(() => git(root, ["worktree", "remove", "--force", integrationWorktree]))
  await git(root, ["branch", "-D", planBranch])
  await serializedWorktree(() => git(root, ["worktree", "prune"]))
  checkpoint.phase = "landed"
  await saveCheckpoint(root, checkpoint)
  await publishActivity(deps, {
    stage: "landing",
    label: "landing plan",
    completed: 1,
    total: 1,
    startedAt: landingStarted,
  })
  try {
    await migrateLocalSettings(root)
  } catch (error) {
    deps.log(`Factory ${plan.slug}: local settings migration failed: ${errorMessage(error)}`)
  }
  return `completed: plan ${plan.slug} — ${runnable.length}/${runnable.length} task(s) landed${skipped.length > 0 ? `, ${skipped.length} gated task(s) skipped` : ""}, integration review closed after ${integration.rounds} round(s), landed on ${config.baseBranch} as ${landed.slice(0, 10)} (${config.landStrategy})${followUpReport(integration.followUps, plan)}`
}

/** One single-line `[severity] title (file)` entry per accepted minor finding, in review order. */
function followUpEntries(findings: readonly Finding[]): string[] {
  return findings.map(
    (finding) =>
      `[${finding.severity ?? "minor"}] ${singleLine(finding.title)}${finding.file ? ` (${singleLine(finding.file)})` : ""}`,
  )
}

/** Collapse reviewer-supplied text to one line so it cannot break a record or commit layout. */
function singleLine(text: string): string {
  return text.replace(WHITESPACE_RUN_PATTERN, " ").trim()
}

/** The completion report's follow-up suffix, naming where the host recorded them. */
function followUpReport(findings: readonly Finding[], plan: Plan): string {
  const entries = followUpEntries(findings)
  if (entries.length === 0) return ""
  return `; ${entries.length} minor follow-up(s) recorded in ${plan.relPath}/STATUS.md and the landing commit: ${entries.join("; ")}`
}

/** A landing commit body section listing accepted minor findings, or nothing when there are none. */
function followUpSection(findings: readonly Finding[]): string {
  const entries = followUpEntries(findings)
  if (entries.length === 0) return ""
  return `Follow-ups (minor integration findings accepted at review):\n${entries.map((entry) => `- ${entry}`).join("\n")}\n`
}

function formatLandedTask(task: Task, checkpoint: Checkpoint): string {
  const landingOid = checkpoint.tasks[task.id]?.landingOid
  return `- ${task.id}: ${task.title}${landingOid ? ` (merged as ${landingOid})` : ""}`
}

async function mergePlan(options: {
  root: string
  strategy: FactoryConfig["landStrategy"]
  gates: FactoryConfig["gates"]
  planBranch: string
  plan: Plan
  runnable: Task[]
  skipped: string[]
  integration: IntegrationAcceptance
  taskLines: string
}): Promise<void> {
  const { root, strategy, gates, planBranch, plan, runnable, skipped, integration, taskLines } =
    options
  const followUps = followUpSection(integration.followUps)
  if (strategy === "merge") {
    await gitOk(root, [
      "merge",
      "--no-ff",
      planBranch,
      "-m",
      `chore: merge plan ${plan.slug}`,
      ...(followUps ? ["-m", followUps.trimEnd()] : []),
    ])
    return
  }
  await gitOk(root, ["merge", "--squash", planBranch])
  await commitSquashedPlan(
    root,
    planBranch,
    `chore: land plan ${plan.slug}\n\nPlan ${plan.relPath} executed by the makina factory: ${runnable.length} task(s) landed, integration review closed after ${integration.rounds} round(s)${skipped.length > 0 ? `, ${skipped.length} gated task(s) skipped` : ""}.\n\nTasks:\n${taskLines}\n\nGates:\n${gates.map((gate) => `- ${gate.name}: ${gate.command}`).join("\n")}\n${followUps ? `\n${followUps}` : ""}`,
  )
}

/** NUL-separated path list from a `git diff --name-only -z` invocation. */
async function diffPaths(root: string, args: string[]): Promise<string[]> {
  const out = await gitOk(root, ["diff", "--name-only", "--no-renames", "-z", ...args])
  return out.split("\0").filter((path) => path !== "")
}

/**
 * Commit exactly the plan's squash-staged changes in the base checkout. Unlike
 * `git add -A`, this never sweeps untracked or modified local files into the
 * landing; a force-staged local settings file the plan did not change is
 * unstaged while its working copy is kept, and any other index drift fails
 * closed before a commit is written.
 * @throws {Error} When the staged paths differ from the plan branch's changes.
 */
async function commitSquashedPlan(
  root: string,
  planBranch: string,
  message: string,
): Promise<void> {
  const planPaths = new Set(await diffPaths(root, ["HEAD", planBranch]))
  let staged = await diffPaths(root, ["--cached"])
  if (staged.includes(LOCAL_FACTORY_SETTINGS_PATH) && !planPaths.has(LOCAL_FACTORY_SETTINGS_PATH)) {
    await gitOk(root, ["restore", "--staged", "--", LOCAL_FACTORY_SETTINGS_PATH])
    staged = await diffPaths(root, ["--cached"])
  }
  const stagedPaths = new Set(staged)
  const unexpected = staged.filter((path) => !planPaths.has(path))
  const missing = [...planPaths].filter((path) => !stagedPaths.has(path))
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(
      `refusing to land ${planBranch}: the squash index does not match the plan branch${unexpected.length > 0 ? `; unexpected staged path(s): ${unexpected.join(", ")}` : ""}${missing.length > 0 ? `; missing plan path(s): ${missing.join(", ")}` : ""} — the base checkout keeps the uncommitted squash for inspection and the plan branch is preserved`,
    )
  }
  await gitOk(root, ["commit", "-m", message])
}

/** One task through develop → gates → review → land, honoring the caps. */
async function runTask(deps: FactoryDeps, options: TaskRunOptions): Promise<TaskOutcome> {
  const context = await prepareTask(deps, options)
  let outcome: TaskOutcome = {
    task: context.task,
    ok: false,
    detail: "host lifecycle failed before a task outcome was recorded",
  }
  let summary = "Task orchestration could not finish."
  const orchestration: { driven?: boolean } = {}
  try {
    const result = await driveFreshOrchestrators(context, orchestration)
    outcome = { task: context.task, ...result.outcome }
    summary = result.summary
    return outcome
  } catch (error) {
    if (context.tstate.stage === "done") {
      outcome = { task: context.task, ok: true, detail: context.tstate.landingOid ?? "landed" }
      summary = `Task landed, but orchestrator lifecycle failed: ${errorMessage(error)}`
      throw error
    }
    summary = errorMessage(error)
    if (error instanceof TaskTerminalError) {
      // The nested landing work already recorded this failure exactly once.
      outcome = { task: context.task, ok: false, detail: error.progress.evidence }
      return outcome
    }
    // A run stop interrupts role turns and the coordinator; it is not a task failure.
    if (await runStopRequested(deps)) {
      outcome = await stopTask(context, stopCause(deps))
      return outcome
    }
    outcome = await failTask(context, errorMessage(error))
    return outcome
  } finally {
    try {
      await removeDeveloper(context)
    } finally {
      if (context.deps.taskOrchestrator) {
        if (orchestration.driven !== true)
          await finishTrackedSession(deps, deps.invokingSessionID, context.deps.taskOrchestrator.id)
        await finishTaskOrchestrator(context.deps.taskOrchestrator, outcome, summary)
      }
    }
  }
}

/**
 * Drive a coordinator to a verified outcome, replacing a deleted or silent
 * coordinator session with a fresh one bound to the persisted task stage.
 * Replacements draw from the same task-level session-recovery budget as stage
 * restarts, are parented to the invoking chat with the run-level session API,
 * and never start after a run stop. Each coordinator is untracked once its
 * drive settles, because the drive has already finished its session.
 */
function driveFreshOrchestrators(
  context: TaskRunContext,
  orchestration: { driven?: boolean },
): Promise<{ outcome: { ok: boolean; detail: string }; summary: string }> {
  const { deps, checkpoint, tstate } = context
  return repeatSequentially(async () => {
    await startTaskOrchestrator(context)
    const orchestrator = context.deps.taskOrchestrator
    if (!orchestrator) throw new Error("task orchestrator was not created")
    orchestration.driven = true
    try {
      return await driveTaskOrchestrator(orchestrator, createTaskDriver(context))
    } catch (error) {
      // A deleted coordinator is a host-state failure, not a task failure.
      const recoveries = tstate.transientRetries + 1
      if (
        !isRecoverableRoleSession(error) ||
        tstate.stage === "done" ||
        deps.signal?.aborted ||
        recoveries > MAX_ROLE_SESSION_RECOVERIES
      )
        throw error
      tstate.transientRetries = recoveries
      await saveCheckpoint(deps.root, checkpoint)
      deps.log(
        `task ${context.task.id}: orchestrator session ${error instanceof SessionNoReplyError ? "produced no assistant reply" : "disappeared"}; starting a fresh coordinator at ${tstate.stage} (${recoveries}/${MAX_ROLE_SESSION_RECOVERIES})`,
      )
      // Retire the dead coordinator's worker under its own scope before restoring run-level deps.
      await removeDeveloper(context)
      context.deps = deps
      return REPEAT
    } finally {
      deps.untrackSession?.(orchestrator.id)
    }
  })
}

/** Nest task workers under an explicitly titled coordinator, leaving plan-level work in the main chat. */
async function startTaskOrchestrator(context: TaskRunContext): Promise<void> {
  const { deps, task, worktree, tstate, checkpoint } = context
  const spawn = {
    parentID: deps.invokingSessionID,
    title: `Task orchestrator: ${task.file}`,
    directory: deps.root,
    agent: "build",
    permissions: [
      ...reviewerRules(deps.plan),
      { action: "shell", resource: "*", effect: "deny" },
      { action: "makina_task", resource: "*", effect: "allow" },
    ],
    model: deps.orchestratorModel ?? "",
    verification: [],
  }
  const id = await spawnTrackedSession(deps, spawn)
  const taskOrchestrator: TaskOrchestrator = {
    api: deps.api,
    id,
    parentId: deps.invokingSessionID,
    slug: task.id,
    file: task.file,
    worktree,
    brief: `Approved plan: ${join(worktree, deps.plan.relPath, "PLAN.md")}\nArchitecture: ${join(worktree, deps.plan.relPath, "ARCHITECTURE.md")}\nTask worktree: ${worktree}\n${instructionBlock(context.instructions, worktree)}\n\n# Task ${task.file} — ${task.title}\n\n${task.body.trim()}`,
    spawn,
    architectModel: resolvedRoleModel(deps.config, "architect"),
    architectGates: architectTaskChecks(deps.plan, task, deps.config),
    // A run stop cancels the coordinator's own turn, not only the stages it starts.
    turns: {
      retries: deps.config.agentRetries,
      backoffMs: deps.config.agentRetryBackoffMs,
      signal: deps.signal,
    },
  }
  context.deps = {
    ...deps,
    api: taskRoleApi(deps.api, id),
    invokingSessionID: id,
    taskOrchestrator,
  }
  tstate.orchestratorSessionID = id
  await saveCheckpoint(deps.root, checkpoint)
}

function taskStage(deps: FactoryDeps, stage: string): Promise<void> {
  return deps.taskOrchestrator ? orchestratorStage(deps.taskOrchestrator, stage) : Promise.resolve()
}

function taskTurnOptions(deps: FactoryDeps) {
  return {
    retries: deps.config.agentRetries,
    backoffMs: deps.config.agentRetryBackoffMs,
    signal: deps.taskSignal,
  }
}

/** Refuse checkpoint paths outside task ownership, then attach and claim the task's checkout. */
async function prepareTask(deps: FactoryDeps, options: TaskRunOptions): Promise<TaskRunContext> {
  const { checkpoint, task, statuses, serialized } = options
  const tstate = taskState(checkpoint, task.id)
  const { root, plan } = deps
  const worktree = join(slugDir(root, plan.slug), "wt", task.id)
  const taskBranch = `makina/${plan.slug}/${task.id}`
  if (
    (tstate.worktree && tstate.worktree !== worktree) ||
    (tstate.branch && tstate.branch !== taskBranch)
  ) {
    throw new Error(
      `refused: task ${task.id} checkpoint points outside its owned worktree or branch`,
    )
  }
  const context: TaskRunContext = {
    deps,
    checkpoint,
    task,
    statuses,
    serialized,
    tstate,
    worktree,
    taskBranch,
    developed: false,
    instructions: { agreements: [], readmes: [] },
  }
  tstate.worktree = context.worktree
  tstate.branch = context.taskBranch
  await saveCheckpoint(root, checkpoint)
  await attachTaskWorktree(context)
  await claimTask(context)
  context.instructions = await collectInstructionFiles(context.worktree, task.touches)
  return context
}

/**
 * Preserve an existing task checkout or reattach its branch before creating a
 * new task branch. Worktree registration runs only under the process-wide
 * worktree serializer; the landing lock is held just long enough to read a
 * settled plan-branch tip, so a new branch never forks between a landing's
 * merge and its record commit.
 */
async function attachTaskWorktree(context: TaskRunContext): Promise<void> {
  const { root, log } = context.deps
  const { task, worktree, taskBranch, checkpoint, serialized } = context
  if (await pathPresent(worktree)) {
    log(`task ${task.id}: resuming in existing worktree`)
    return
  }
  if (await branchExists(root, taskBranch)) {
    await serializedWorktree(() => gitOk(root, ["worktree", "add", worktree, taskBranch]))
    log(`task ${task.id}: reattached worktree on ${taskBranch}`)
    return
  }
  const forkPoint = await serialized(() => revParse(root, checkpoint.planBranch))
  await serializedWorktree(() =>
    gitOk(root, ["worktree", "add", "-b", taskBranch, worktree, forkPoint]),
  )
  log(`task ${task.id}: worktree on ${taskBranch}`)
}

/** Restore the host-owned packet before claiming work; failed tasks receive fresh retry counters. */
async function claimTask(context: TaskRunContext): Promise<void> {
  const { plan, log } = context.deps
  const { task, worktree, tstate } = context
  await restorePlanRecord(worktree, plan.relPath)
  if (task.status === "todo") {
    await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
    // A stopped task resumes on a branch that already carries its claim.
    if (!(await statusClean(worktree))) await commitAll(worktree, `chore: claim task ${task.id}`)
    return
  }
  if (task.status !== "failed") {
    return
  }
  tstate.gateAttempts = 0
  tstate.gateFailureFingerprint = undefined
  tstate.failureReason = undefined
  tstate.reviewAttempts = 0
  tstate.mergeAttempts = 0
  tstate.transientRetries = 0
  tstate.developerFailureCount = 0
  tstate.architectTakenOver = false
  tstate.implementation = undefined
  await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
  await commitAll(worktree, `chore: retry task ${task.id}`)
  log(`task ${task.id}: retrying with a fresh budget`)
}

function createDevelopPacket(context: TaskRunContext): string {
  const { deps, task, worktree, instructions } = context
  const { plan, root } = deps
  return developBriefPacket({
    plan,
    task,
    worktree,
    root,
    instructions,
    checks: taskChecks(task, deps.config),
  })
}

function implementationRole(context: TaskRunContext): "developer" | "architect" {
  return context.task.role === "architect" || context.tstate.architectTakenOver
    ? "architect"
    : "developer"
}

/** Persist implementation context; failed workers are retired before a fresh retry or architect takeover. */
async function developTask(
  context: TaskRunContext,
  prompt: string,
  instructions = "",
  titleSuffix?: string,
): Promise<string> {
  const { deps, checkpoint, task, tstate, worktree } = context
  const { api, config, invokingSessionID, log, plan, root } = deps
  const role = implementationRole(context)
  const stage = role === "architect" ? "architect" : "develop"
  const model = resolvedRoleModel(config, role)
  if (!context.developed) {
    context.developed = true
    log(`task ${task.id}: developing in a ${role} subagent on ${model} — ${task.title}`)
  }
  tstate.stage = stage
  tstate.implementation = { role, instructions, report: "" }
  await saveCheckpoint(root, checkpoint)
  await taskStage(deps, stage)
  if (!context.developerSessionId) {
    context.developerSessionId = await spawnTrackedSession(deps, {
      parentID: invokingSessionID,
      title: `${role === "architect" ? "Architect" : "Developer"}: ${task.file}${titleSuffix ?? (role === "architect" && task.role !== "architect" ? " — takeover" : "")}`,
      directory: worktree,
      agent: "build",
      permissions: role === "architect" ? architectVerificationRules() : developerRules(plan),
      verification:
        role === "architect" ? architectTaskChecks(plan, task, config) : taskChecks(task, config),
      unrestrictedVerification: role === "architect",
      model,
    })
  }
  const reply = await promptAndExtract(api, context.developerSessionId, prompt, {
    retries: config.agentRetries,
    backoffMs: config.agentRetryBackoffMs,
    signal: deps.taskSignal,
  })
  tstate.implementation.report = reply
  await saveCheckpoint(root, checkpoint)
  await roleMilestone(
    api,
    invokingSessionID,
    `${role === "architect" ? "Architect" : "Developer"} ${task.id}:\n${reply.slice(0, MAX_ROLE_SUMMARY_CHARACTERS)}`,
    {
      childSessionID: context.developerSessionId,
      task: task.id,
      role,
      stage: "result",
    },
  )
  return reply
}

/** Clear the owned developer ID before best-effort removal so repeated cleanup is harmless. */
async function removeDeveloper(context: TaskRunContext): Promise<void> {
  if (!context.developerSessionId) {
    return
  }
  const sessionId = context.developerSessionId
  context.developerSessionId = undefined
  await finishTrackedSession(context.deps, context.deps.invokingSessionID, sessionId)
}

/**
 * Keep a task interrupted by a run stop resumable: its persisted stage and
 * retry budgets stay as they are, its interrupted work is preserved on the task
 * branch, no failure record or milestone is written, and the scheduler reports
 * the run as stopped rather than failed.
 */
async function stopTask(context: TaskRunContext, cause: string): Promise<TaskOutcome> {
  const { deps, task, checkpoint, tstate } = context
  await preserveInterruptedWork(context)
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(`task ${task.id}: stopped at ${tstate.stage} — ${cause}`)
  return { task, ok: false, stopped: true, detail: `stopped at ${tstate.stage}: ${cause}` }
}

/**
 * Leave an interrupted task checkout clean for an owned resume: abandon an
 * unfinished conflict merge (landing replays it), restore the host-owned plan
 * record, and commit any in-progress implementation work on the task branch.
 */
async function preserveInterruptedWork(context: TaskRunContext): Promise<void> {
  const { deps, task, worktree } = context
  if ((await git(worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0) {
    await gitOk(worktree, ["merge", "--abort"])
  }
  await restorePlanRecord(worktree, deps.plan.relPath)
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: preserve interrupted work on task ${task.id}`)
  }
}

/** Preserve failed work, record failure in the scheduler and checkpoint, and release its developer. */
async function failTask(context: TaskRunContext, detail: string): Promise<TaskOutcome> {
  const { deps, task, statuses, worktree, checkpoint, tstate } = context
  const { root, plan, log } = deps
  statuses.set(task.id, "failed")
  await restorePlanRecord(worktree, plan.relPath)
  await writeTaskStatus(worktree, plan, task, { status: "failed" }).catch(noop)
  await commitAll(worktree, `chore: mark task ${task.id} failed`).catch(noop)
  tstate.stage = "failed"
  tstate.failureReason = detail.split("\n")[0]
  await saveCheckpoint(root, checkpoint)
  log(`task ${task.id}: failed — ${detail.split("\n")[0]}`)
  await roleMilestone(deps.api, deps.invokingSessionID, `Task ${task.id} failed: ${detail}`, {
    task: task.id,
    stage: "failed",
  })
  await removeDeveloper(context)
  return { task, ok: false, detail }
}

interface TaskDriveState {
  context: TaskRunContext
  stage: "develop" | "architect" | "gate" | "review" | "land"
  accepted: boolean
  acceptedHead?: string
}

/** Only the task-orchestrator's native tool invokes these transitions; the main scheduler waits. */
function createTaskDriver(context: TaskRunContext): TaskDriver {
  const state: TaskDriveState = {
    context,
    stage: initialTaskStage(context),
    accepted: false,
  }
  return {
    initial: taskProgress(
      state,
      `Task ready for its orchestrator.\n${failureHistoryPacket(context.tstate)}`,
    ),
    advance: async (instructions, signal) => {
      context.deps = { ...context.deps, taskSignal: signal }
      try {
        signal.throwIfAborted()
        const progress = await advanceTaskWithSessionRecovery(state, instructions, signal)
        if (!progress.done) signal.throwIfAborted()
        return progress
      } catch (error) {
        if (error instanceof TaskTerminalError) return error.progress
        if (context.tstate.stage === "done") throw error
        if (signal.aborted || context.deps.signal?.aborted) {
          // An interrupted tool call, lost coordinator or run stop is not a task failure: keep the
          // persisted stage and every retry budget, and retire only the interrupted worker.
          await removeDeveloper(context).catch((cleanupError: unknown) =>
            context.deps.log(
              `task ${context.task.id}: interrupted worker cleanup failed: ${errorMessage(cleanupError)}`,
            ),
          )
          throw error
        }
        return terminalTaskProgress(await failTask(context, errorMessage(error)))
      }
    },
  }
}

/** Resume at the persisted stage so a replacement orchestrator cannot replay landed or reviewed work. */
function initialTaskStage(context: TaskRunContext): TaskDriveState["stage"] {
  const persisted = context.tstate.stage
  if (persisted === "review" || persisted === "land") return "review"
  if (persisted === "gate" || context.task.status === "in_review") return "gate"
  return implementationRole(context) === "architect" ? "architect" : "develop"
}

/**
 * Retry one stage after its role session disappeared or never replied. Session
 * recovery draws from the task-level {@link MAX_ROLE_SESSION_RECOVERIES} budget,
 * shared with coordinator replacement, and never consumes developer, gate or
 * review caps; cancellation (the stage signal or a run stop) is never recovered.
 */
function advanceTaskWithSessionRecovery(
  state: TaskDriveState,
  instructions: string,
  signal?: AbortSignal,
): Promise<TaskProgress> {
  return repeatSequentially(async () => {
    try {
      return await advanceTaskStage(state, instructions)
    } catch (error) {
      const { context } = state
      const { deps, tstate, checkpoint } = context
      signal?.throwIfAborted()
      deps.signal?.throwIfAborted()
      if (!isRecoverableRoleSession(error)) throw error
      const recoveries = tstate.transientRetries + 1
      if (recoveries > MAX_ROLE_SESSION_RECOVERIES) throw error
      const condition =
        error instanceof SessionNoReplyError ? "produced no assistant reply" : "disappeared"
      tstate.transientRetries = recoveries
      await saveCheckpoint(deps.root, checkpoint)
      deps.log(
        `task ${context.task.id}: role session ${condition} at ${state.stage}; restarting the stage in a fresh session (${recoveries}/${MAX_ROLE_SESSION_RECOVERIES})`,
      )
      await roleMilestone(
        deps.api,
        deps.invokingSessionID,
        `Task ${context.task.id}: a ${state.stage} role session ${condition}; the host is restarting the stage in a fresh session.`,
        {
          task: context.task.id,
          stage: state.stage,
          recovery: recoveries,
        },
      )
      await removeDeveloper(context)
      return REPEAT
    }
  })
}

function taskProgress(state: TaskDriveState, evidence: string): TaskProgress {
  return {
    stage: state.stage,
    done: false,
    evidence,
  }
}

/**
 * A task outcome {@link failTask} already recorded inside nested landing work
 * (conflict resolution or its replayed proof). Outer drivers return the carried
 * progress rather than recording the failure a second time.
 */
class TaskTerminalError extends Error {
  readonly progress: TaskProgress

  constructor(progress: TaskProgress) {
    super(progress.evidence)
    this.name = "TaskTerminalError"
    this.progress = progress
  }
}

/** Surface terminal progress from nested landing work as a {@link TaskTerminalError}. */
function throwIfTerminal(progress: TaskProgress): void {
  if (progress.done) throw new TaskTerminalError(progress)
}

function terminalTaskProgress(outcome: TaskOutcome): TaskProgress {
  return {
    stage: outcome.ok ? "done" : "failed",
    done: true,
    evidence: outcome.detail,
    outcome: { ok: outcome.ok, detail: outcome.detail },
  }
}

function focusedPacket(packet: string, instructions: string): string {
  return `${packet}\n\n# Task orchestrator instructions\n${instructions}`
}

async function advanceTaskStage(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  switch (state.stage) {
    case "develop":
    case "architect":
      return advanceTaskImplementation(state, instructions)
    case "gate":
      return advanceTaskGates(state)
    case "review":
      return advanceTaskReview(state, instructions)
    case "land": {
      if (!state.accepted)
        throw new Error("refused: landing requires independent review acceptance")
      if (
        (await revParse(state.context.worktree, "HEAD")) !== state.acceptedHead ||
        !(await statusClean(state.context.worktree))
      ) {
        throw new Error("Task checkout changed after review; refusing to land unverified work")
      }
      return terminalTaskProgress(await acceptTaskReview(state.context))
    }
    default:
      throw new Error("refused: unknown task stage")
  }
}

function failureHistoryPacket(tstate: TaskCheckpoint): string {
  const failures = tstate.developerFailures ?? []
  if (failures.length === 0) return ""
  return `# Failed implementation history
The prior attempt did not pass; use every report and check below to avoid repeating failed approaches.
${failures.map((failure, index) => `## Failure ${index + 1} (${failure.stage})\nOrchestrator instructions:\n${failure.instructions}\nWorker report and diagnosis:\n${failure.report}\nHost evidence:\n${failure.evidence}`).join("\n\n")}`
}

async function advanceTaskImplementation(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  const { context } = state
  const packet =
    implementationRole(context) === "architect"
      ? architectTakeoverPacket({
          plan: context.deps.plan,
          task: context.task,
          worktree: context.worktree,
          root: context.worktree,
          instructions: context.instructions,
        })
      : createDevelopPacket(context)
  const prompt = focusedPacket(`${packet}\n\n${failureHistoryPacket(context.tstate)}`, instructions)
  let reply: string
  try {
    reply = await developTask(context, prompt, instructions)
  } catch (error) {
    context.deps.taskSignal?.throwIfAborted()
    if (isRecoverableRoleSession(error)) throw error
    if (error instanceof SessionTurnError)
      return escalateTaskBlocker(
        state,
        "develop",
        `Implementation session failed: ${errorMessage(error)}`,
      )
    return retryTaskImplementation(
      state,
      "develop",
      `Implementation session failed: ${errorMessage(error)}`,
    )
  }
  const report = parseDeveloperReport(reply)
  if (report?.blocker === "plan") {
    return escalateTaskBlocker(
      state,
      "develop",
      `Plan contract blocker: ${report.reason}\n${report.failed.join("\n")}`,
    )
  }
  if (!report || report.status === "FAILED") {
    return retryTaskImplementation(
      state,
      "develop",
      report
        ? `${report.reason}\n${report.failed.join("\n")}`
        : "Implementation did not return a valid report with attempted approaches and failure diagnostics.",
    )
  }
  state.stage = "gate"
  return taskProgress(state, reply)
}

/** Structural blockers get one editable architect owner, never another developer or implicit plan amendment. */
async function escalateTaskBlocker(
  state: TaskDriveState,
  stage: DeveloperFailure["stage"],
  evidence: string,
): Promise<TaskProgress> {
  const { context } = state
  const { tstate, deps, checkpoint } = context
  const failures = tstate.developerFailures ?? []
  failures.push({
    stage,
    instructions: tstate.implementation?.instructions ?? "",
    report: tstate.implementation?.report ?? "",
    evidence,
  })
  tstate.developerFailures = failures
  if (implementationRole(context) === "architect") {
    return terminalTaskProgress(
      await failTask(
        context,
        `${evidence}\nArchitect resolution exhausted; authorized stopped-run repair is required if the approved contract must change.\n${failureHistoryPacket(tstate)}`,
      ),
    )
  }
  tstate.architectTakenOver = true
  tstate.stage = "architect"
  state.stage = "architect"
  state.accepted = false
  state.acceptedHead = undefined
  await saveCheckpoint(deps.root, checkpoint)
  await removeDeveloper(context)
  await taskStage(deps, "architect")
  return taskProgress(
    state,
    `Architect resolution required: diagnose the blocker and implement a solution within the approved contract; do not amend requirements, waive gates, change pinned models or approve your own work.\n${failureHistoryPacket(tstate)}`,
  )
}

async function collectFailureDiagnosis(context: TaskRunContext, evidence: string): Promise<void> {
  const { developerSessionId, deps, tstate } = context
  if (!(developerSessionId && tstate.implementation)) return
  let diagnosis: string
  try {
    const reply = await promptAndExtract(
      deps.api,
      developerSessionId,
      developerFailurePacket(evidence),
      taskTurnOptions(deps),
    )
    const report = parseDeveloperReport(reply)
    diagnosis =
      report?.status === "FAILED" ? reply : `Invalid failure diagnosis (expected FAILED):\n${reply}`
  } catch (error) {
    deps.taskSignal?.throwIfAborted()
    diagnosis = `Failure diagnosis unavailable: ${errorMessage(error)}`
  }
  tstate.implementation.report += `\n\nFailure diagnosis:\n${diagnosis}`
}

/** Retire the failed worker, persist its complete diagnostics, and enforce a shared task retry budget. */
async function retryTaskImplementation(
  state: TaskDriveState,
  stage: DeveloperFailure["stage"],
  evidence: string,
): Promise<TaskProgress> {
  const { context } = state
  const { deps, tstate, checkpoint } = context
  if (stage !== "develop") await collectFailureDiagnosis(context, evidence)
  const failures = tstate.developerFailures ?? []
  failures.push({
    stage,
    instructions: tstate.implementation?.instructions ?? "",
    report: tstate.implementation?.report || "No implementation reply was available.",
    evidence,
  })
  tstate.developerFailures = failures
  if (context.task.role === "architect") {
    return retryAssignedArchitect(state, evidence)
  }
  if (tstate.architectTakenOver) {
    await saveCheckpoint(deps.root, checkpoint)
    return terminalTaskProgress(
      await failTask(
        context,
        `Architect takeover failed at ${stage}:\n${evidence}\n${failureHistoryPacket(tstate)}`,
      ),
    )
  }
  tstate.developerFailureCount = (tstate.developerFailureCount ?? 0) + 1
  tstate.architectTakenOver = developerBudgetExhausted(context)
  state.stage = tstate.architectTakenOver ? "architect" : "develop"
  tstate.stage = state.stage
  await saveCheckpoint(deps.root, checkpoint)
  await removeDeveloper(context)
  const decision = tstate.architectTakenOver
    ? "Developer retry budget exhausted; advance to let the architect implement this task itself with the entire failure history."
    : `Fresh developer retry ${tstate.developerFailureCount}/${deps.config.developerRetries}; include the failure reason and a corrective direction in your next instructions.`
  deps.log(`task ${context.task.id}: ${decision}`)
  await taskStage(deps, state.stage)
  return taskProgress(state, `${decision}\n${failureHistoryPacket(tstate)}`)
}

function developerBudgetExhausted(context: TaskRunContext): boolean {
  const { tstate, deps } = context
  return (tstate.developerFailureCount ?? 0) > deps.config.developerRetries
}

/** Assigned architects retain bounded ownership across proof/review corrections, never spawning a developer. */
async function retryAssignedArchitect(
  state: TaskDriveState,
  evidence: string,
): Promise<TaskProgress> {
  const { context } = state
  const { tstate, deps, checkpoint } = context
  tstate.developerFailureCount = (tstate.developerFailureCount ?? 0) + 1
  if (developerBudgetExhausted(context)) {
    // Make the spent budget durable before the failure record is written.
    await saveCheckpoint(deps.root, checkpoint)
    return terminalTaskProgress(
      await failTask(
        context,
        `Assigned architect retry budget exhausted:\n${evidence}\n${failureHistoryPacket(tstate)}`,
      ),
    )
  }
  state.stage = "architect"
  tstate.stage = "architect"
  await saveCheckpoint(deps.root, checkpoint)
  await removeDeveloper(context)
  await taskStage(deps, "architect")
  return taskProgress(
    state,
    `Assigned architect correction ${tstate.developerFailureCount}/${deps.config.developerRetries}; retain architect implementation ownership.\n${failureHistoryPacket(tstate)}`,
  )
}

async function advanceTaskGates(state: TaskDriveState): Promise<TaskProgress> {
  const results = await runTaskGates(state.context)
  const evidence = results.map((result) => result.output).join("\n")
  if (results.every((result) => result.passed)) {
    state.context.tstate.gateFailureFingerprint = undefined
    state.stage = "review"
    return taskProgress(state, evidence)
  }
  state.context.tstate.gateAttempts += 1
  const blocker = gateBlocker(results, state.context.tstate.gateFailureFingerprint)
  state.context.tstate.gateFailureFingerprint = results.find(
    (result) => !result.passed,
  )?.fingerprint
  if (blocker) return escalateTaskBlocker(state, "gate", blocker)
  return retryTaskImplementation(state, "gate", evidence)
}

async function advanceTaskReview(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  let review: TaskReview
  try {
    review = await requestTaskReview(state.context, instructions)
  } catch (error) {
    state.context.deps.taskSignal?.throwIfAborted()
    if (!(error instanceof ReviewDeliveryError)) throw error
    return escalateTaskBlocker(
      state,
      "review",
      `Independent review session failed: ${errorMessage(error)}`,
    )
  }
  const { verdict, reviewedHead } = review
  if (!verdict)
    return escalateTaskBlocker(
      state,
      "review",
      "Independent review returned no valid verdict after format correction",
    )
  if (verdict.verdict === "ACCEPT") {
    state.accepted = true
    // The review's read-only guard already proved HEAD is this snapshot with a clean tree.
    state.acceptedHead = reviewedHead
    state.stage = "land"
    return taskProgress(state, JSON.stringify(verdict))
  }
  state.context.tstate.reviewAttempts += 1
  return retryTaskImplementation(state, "review", rejectionChecklist(verdict))
}

/**
 * Persist the gate stage and run commands in configured order within the
 * shared task checkout. Gates prove the tree they were given: a moved HEAD or
 * plan-record change fails closed, and any other project-file change (ignored
 * build output excepted) turns the sweep into a failed proof, so gate-produced
 * edits are never committed as the reviewed snapshot.
 */
async function runTaskGates(context: TaskRunContext): Promise<GateResult[]> {
  const { config } = context.deps
  const { tstate, checkpoint, worktree } = context
  tstate.stage = "gate"
  await saveCheckpoint(context.deps.root, checkpoint)
  await taskStage(context.deps, "gate")
  await restorePlanRecord(worktree, context.deps.plan.relPath)
  const gateHead = await revParse(worktree, "HEAD")
  const before = await checkoutSnapshot(worktree)
  const results = await runGates(taskChecks(context.task, config), worktree, context.deps.log, {
    signal: context.deps.taskSignal,
  })
  const recordChanges = await gitOk(worktree, [
    "status",
    "--porcelain",
    "--",
    context.deps.plan.relPath,
  ])
  if (recordChanges !== "" || (await revParse(worktree, "HEAD")) !== gateHead) {
    await restorePlanRecord(worktree, context.deps.plan.relPath)
    throw new Error("Task gate changed the approved plan record; its proof is invalid")
  }
  if ((await checkoutSnapshot(worktree)) !== before) results.push({ ...GATE_MUTATION_RESULT })
  context.gatesOutput = `Checkout: ${worktree}\nVerified task: ${context.task.id}\n${results.map((result) => result.output).join("\n")}\nGroup/full checks are deferred to host integration; their absence at task review is not a finding.`
  await roleMilestone(
    context.deps.api,
    context.deps.invokingSessionID,
    results.map((result) => result.output).join("\n"),
    {
      task: context.task.id,
      stage: "gate",
      passed: results.every((result) => result.passed),
    },
  )
  return results
}

/** A failed model turn after successful reviewer cleanup and read-only snapshot validation. */
class ReviewDeliveryError extends Error {}

/** One independent task review: its verdict, if valid, and the snapshot it judged. */
interface TaskReview {
  verdict: Verdict | null
  /** Commit the reviewer judged; HEAD still equals it with a clean tree after cleanup. */
  reviewedHead: string
}

/**
 * Commit the task's review snapshot after restoring the approved plan record.
 * Each configured reviewer gets a fresh read-only session, one verdict-format retry, and cleanup.
 */
async function requestTaskReview(context: TaskRunContext, instructions = ""): Promise<TaskReview> {
  const { deps, task, worktree, checkpoint, tstate } = context
  const { config, invokingSessionID, log, plan, root } = deps
  await restorePlanRecord(worktree, plan.relPath)
  await writeTaskStatus(worktree, plan, task, { status: "in_review" })
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: submit task ${task.id} for review`)
  }
  tstate.stage = "review"
  await saveCheckpoint(root, checkpoint)
  await taskStage(deps, "review")
  const review = await taskReviewDiff(worktree, {
    planBranch: checkpoint.planBranch,
    planPath: plan.relPath,
  })
  const { diff, head: reviewedHead } = review
  const model = resolvedRoleModel(config, "reviewer")
  log(
    `task ${task.id}: review round ${tstate.reviewAttempts + 1} — a fresh read-only subagent on ${model} judges the diff`,
  )
  const packet = `${taskReviewPacket(context, diff, instructions)}\n\n# Host review provenance\nSnapshot: ${reviewedHead}\nAll best common ancestors: ${review.bases.join(", ")}\nComparison base: ${review.base}\nOnly this plan's independently protected records and tool lockfiles are omitted; all implementation changes, including paths outside touches, remain in the diff.`
  const reviewerSessionId = await spawnTrackedSession(deps, {
    parentID: invokingSessionID,
    title: `Reviewer: ${task.file}`,
    directory: worktree,
    agent: "build",
    permissions: reviewerRules(plan),
    verification: taskChecks(task, config),
    model,
  })
  tstate.reviewerSessionID = reviewerSessionId
  await saveCheckpoint(root, checkpoint)
  let verdict: Verdict | null = null
  let deliveryError: TransientError | undefined
  try {
    await assertReadOnlyReview(worktree, reviewedHead)
    verdict = await taskReviewVerdict(context, reviewerSessionId, packet)
  } catch (error) {
    if (!(error instanceof TransientError)) throw error
    deliveryError = error
  } finally {
    try {
      await finishTrackedSession(deps, invokingSessionID, reviewerSessionId)
    } finally {
      await assertReadOnlyReview(worktree, reviewedHead)
    }
  }
  // Cleanup and snapshot errors must remain terminal, never be mistaken for a recoverable model reply.
  // A vanished reviewer session is recoverable in a fresh independent session.
  if (isRecoverableRoleSession(deliveryError)) throw deliveryError
  if (deliveryError) throw new ReviewDeliveryError(deliveryError.message, { cause: deliveryError })
  return { verdict, reviewedHead }
}

async function assertReadOnlyReview(worktree: string, reviewedHead: string): Promise<void> {
  if ((await revParse(worktree, "HEAD")) !== reviewedHead || !(await statusClean(worktree))) {
    throw new Error(
      "Read-only task reviewer changed the checkout; review and prior proofs are invalid",
    )
  }
}

async function taskReviewVerdict(
  context: TaskRunContext,
  sessionId: string,
  packet: string,
): Promise<Verdict | null> {
  const { deps } = context
  const text = await promptAndExtract(deps.api, sessionId, packet, taskTurnOptions(deps))
  const verdict = parseVerdict(text)
  if (verdict) return announceTaskVerdict(context, sessionId, verdict)
  const retryText = await promptAndExtract(
    deps.api,
    sessionId,
    verdictRetryPacket(),
    taskTurnOptions(deps),
  )
  const retried = parseVerdict(retryText)
  if (!retried) return null
  return announceTaskVerdict(context, sessionId, retried)
}

/** Report a parsed task verdict in the main chat, whether the first reply or its retry produced it. */
async function announceTaskVerdict(
  context: TaskRunContext,
  sessionId: string,
  verdict: Verdict,
): Promise<Verdict> {
  const { deps, task } = context
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Task ${task.id}: ${verdict.verdict} (${verdict.findings.length} findings).`,
    { childSessionID: sessionId, task: task.id, role: "reviewer", verdict: verdict.verdict },
  )
  return verdict
}

function taskReviewPacket(context: TaskRunContext, diff: string, instructions: string): string {
  const packet = reviewBriefPacket({
    plan: context.deps.plan,
    task: context.task,
    diff,
    instructions: context.instructions,
    root: context.worktree,
  })
  const evidence =
    context.gatesOutput ||
    "No host task gate evidence is available; request approved lightweight checks and reject any unproved executable Done when."
  return focusedPacket(`${packet}\n\n# Host task gate evidence\n${evidence}`, instructions)
}

async function acceptTaskReview(context: TaskRunContext): Promise<TaskOutcome> {
  const { task, statuses, deps, checkpoint, serialized } = context
  await removeDeveloper(context)
  const landed = await landTask(deps, { checkpoint, task, serialized, statuses })
  if (!landed) {
    return failTask(context, "landing exhausted its merge budget")
  }
  statuses.set(task.id, "done")
  return { task, ok: true, detail: landed }
}

function rejectionChecklist(verdict: Verdict | null): string {
  const findings = verdict?.findings ?? [
    {
      title: "reviewer reply was not a valid verdict object after one retry",
      severity: "major" as const,
    },
  ]
  return [
    "Files to commit (fix these findings):",
    ...findings.map(
      (finding) =>
        `- ${finding.file ?? "(file n/a)"}: ${finding.title}${finding.fix ? ` — ${finding.fix}` : ""}`,
    ),
    "Files to undo (collateral edits, if any): none known",
    "",
    "Reviewer notes:",
    ...findings.map(
      (finding) =>
        `- [${finding.severity ?? "major"}] ${finding.title}${finding.note ? `\n  ${finding.note}` : ""}`,
    ),
  ].join("\n")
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

/**
 * Merge the task branch into the plan branch, replaying conflicts into the task
 * worktree, within the persisted {@link MAX_MERGE_ATTEMPTS} budget. An exhausted
 * budget, including one spent before a resume, fails closed before any further
 * stage update, merge or conflict-resolution spend.
 * @returns The landed task revision's short OID, or undefined once the budget is spent.
 */
function landTask(deps: FactoryDeps, options: TaskRunOptions): Promise<string | undefined> {
  const { checkpoint, task } = options
  const { root } = deps
  const tstate = checkpoint.tasks[task.id]
  return repeatSequentially(async () => {
    const attempt = tstate.mergeAttempts + 1
    if (attempt > MAX_MERGE_ATTEMPTS) return
    tstate.stage = "land"
    tstate.mergeAttempts = attempt
    // Persist each attempt before performing its merge.
    await saveCheckpoint(root, checkpoint)
    await taskStage(deps, "land")
    const outcome = await attemptTaskLanding(deps, options)
    if (outcome.kind === "retry") return REPEAT
    // Announce outside the landing chain so chat delivery never delays other landings.
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Task ${task.id} landed as ${outcome.oid.slice(0, 10)}.`,
      { task: task.id, stage: "done", landingOid: outcome.oid },
    )
    return outcome.oid.slice(0, 10)
  })
}

/** Serialize plan-branch merges, then replay conflicts outside that queue into the task checkout. */
async function attemptTaskLanding(
  deps: FactoryDeps,
  options: TaskRunOptions,
): Promise<{ kind: "retry" } | { kind: "landed"; oid: string }> {
  const { checkpoint, task, serialized } = options
  const integrationWorktree = checkpoint.integrationWorktree
  const taskBranch = checkpoint.tasks[task.id].branch
  const worktree = checkpoint.tasks[task.id].worktree
  const oid = await serialized(async () => {
    const result = await mergeBranch(integrationWorktree, taskBranch, `chore: land task ${task.id}`)
    if (result.code === 0) {
      return finishTaskLanding(deps, options)
    }
    if (result.conflicts.length === 0) {
      throw new Error(`task landing failed: ${result.stderr || result.stdout}`)
    }
    await gitOk(integrationWorktree, ["merge", "--abort"])
  })
  if (oid) {
    return { kind: "landed", oid }
  }
  const replay = await replayPlanBranch({
    deps,
    task,
    planBranch: checkpoint.planBranch,
    worktree,
  })
  if (replay.conflicts.length > 0) {
    await resolveTaskConflict(deps, options, replay.conflicts)
    return { kind: "retry" }
  }
  if (replay.code !== 0) {
    // A merge refused before it started (dirty or untracked paths, a bad ref, a
    // failing hook) is not a conflict a worker can resolve: fail closed on Git's
    // own cause, abandoning any merge state it left so the checkout stays clean.
    await git(worktree, ["merge", "--abort"]).catch(noop)
    throw new Error(`task replay failed: ${replay.stderr || replay.stdout}`)
  }
  return { kind: "retry" }
}

/**
 * Record the task revision and done status on the plan branch and persist the
 * matching checkpoint completion, then remove the task checkout and branch as
 * best-effort cleanup so a cleanup failure can never split the landing record
 * from the checkpoint; leftovers are pruned when the plan lands.
 */
async function finishTaskLanding(deps: FactoryDeps, options: TaskLandingOptions): Promise<string> {
  const { root, plan, log } = deps
  const { checkpoint, task } = options
  const integrationWorktree = checkpoint.integrationWorktree
  const tstate = checkpoint.tasks[task.id]
  const { branch: taskBranch, worktree } = tstate
  const taskOid = await revParse(worktree, "HEAD")
  await writeTaskStatus(integrationWorktree, plan, task, {
    status: "done",
    merged_as: `"${taskOid}"`,
  })
  await commitAll(integrationWorktree, `chore: record landing of ${task.id}`)
  tstate.stage = "done"
  tstate.landingOid = taskOid
  await saveCheckpoint(root, checkpoint)
  log(`task ${task.id}: landed on ${checkpoint.planBranch} as ${taskOid.slice(0, 10)}`)
  try {
    await serializedWorktree(() => gitOk(root, ["worktree", "remove", "--force", worktree]))
    await git(root, ["branch", "-D", taskBranch])
  } catch (error) {
    log(`task ${task.id}: landed checkout cleanup failed: ${errorMessage(error)}`)
  }
  return taskOid
}

function replayPlanBranch(options: {
  deps: FactoryDeps
  task: Task
  planBranch: string
  worktree: string
}): Promise<Awaited<ReturnType<typeof mergeBranch>>> {
  const { deps, task, planBranch, worktree } = options
  deps.log(`task ${task.id}: plan-branch landing conflicted, replaying into the task worktree`)
  return mergeBranch(worktree, planBranch, `chore: merge plan head into ${task.id}`)
}

/**
 * Conflict workers share failure-aware retries and architect ownership with
 * ordinary implementation. One replay context, bound to the pool's real task
 * statuses, carries the resolution through fresh gates and review.
 */
async function resolveTaskConflict(
  deps: FactoryDeps,
  options: TaskRunOptions,
  conflicts: string[],
): Promise<void> {
  const { plan } = deps
  const { checkpoint, task } = options
  const worktree = checkpoint.tasks[task.id].worktree
  const context = await replayTaskContext(deps, options)
  try {
    if (!(await runConflictImplementation(context, conflicts))) return
  } finally {
    await removeDeveloper(context)
  }
  await restorePlanRecord(worktree, plan.relPath, checkpoint.planBranch)
  await writeTaskStatus(worktree, plan, task, { status: "in_review" })
  // Staging marks every conflicted path resolved; conflict markers were already rejected above.
  await gitOk(worktree, ["add", "-A"])
  await commitAll(worktree, `chore: resolve plan-branch conflicts for ${task.id}`)
  // The merge can change instruction files under the task's touches.
  context.instructions = await collectInstructionFiles(worktree, task.touches)
  await verifyConflictReplay(context)
}

/**
 * Run one conflict worker and classify its failure as ordinary implementation
 * does: a lost or silent session abandons the replayed merge and restarts the
 * landing on the session-recovery budget, a terminal provider failure or a
 * reported plan blocker goes straight to the architect, and only an ordinary
 * failed or invalid report or leftover markers spend a developer retry.
 * @returns True once every conflicted path is free of conflict markers.
 */
async function runConflictImplementation(
  context: TaskRunContext,
  conflicts: string[],
): Promise<boolean> {
  const { deps, task, worktree, instructions, tstate } = context
  const input = { plan: deps.plan, task, worktree, root: worktree, instructions }
  const brief =
    implementationRole(context) === "architect"
      ? architectTakeoverPacket(input)
      : developBriefPacket(input)
  const packet = `${resolveConflictPacket(conflicts, worktree)}\n\n${brief}\n\n${failureHistoryPacket(tstate)}`
  let reply: string
  try {
    reply = await developTask(
      context,
      packet,
      `Resolve conflicts in ${conflicts.join(", ")}`,
      " — conflict resolution",
    )
  } catch (error) {
    deps.taskSignal?.throwIfAborted()
    if (isRecoverableRoleSession(error)) {
      // The restarted landing must find its reviewed snapshot, not a half-resolved merge.
      await abortConflictMerge(worktree)
      throw error
    }
    const evidence = `Conflict worker failed: ${errorMessage(error)}`
    if (error instanceof SessionTurnError) return escalateConflictBlocker(context, evidence)
    return retryConflictImplementation(context, evidence)
  }
  const report = parseDeveloperReport(reply)
  if (report?.blocker === "plan") {
    return escalateConflictBlocker(
      context,
      `Plan contract blocker: ${report.reason}\n${report.failed.join("\n")}`,
    )
  }
  if (!report || report.status === "FAILED") {
    return retryConflictImplementation(
      context,
      report
        ? `${report.reason}\n${report.failed.join("\n")}`
        : "Conflict worker did not return a valid implementation report.",
    )
  }
  const unresolved = await conflictMarkerPaths(worktree, conflicts)
  if (unresolved.length === 0) return true
  const evidence = `Unresolved conflict markers remain in: ${unresolved.join(", ")}`
  await collectFailureDiagnosis(context, evidence)
  return retryConflictImplementation(context, evidence)
}

/** The conflicted paths whose resolved content still carries a Git conflict marker. */
async function conflictMarkerPaths(worktree: string, paths: string[]): Promise<string[]> {
  const marked = await Promise.all(
    paths.map(async (path) => ((await hasConflictMarkers(join(worktree, path))) ? path : "")),
  )
  return marked.filter(Boolean)
}

/**
 * Scan one resolved path for conflict markers. A path resolved by deletion, or
 * replaced by a link or directory, has no text to scan, and binary content
 * (Git's heuristic: a NUL byte in its first {@link BINARY_SNIFF_BYTES} bytes)
 * is never decoded as text; every other read error propagates.
 */
async function hasConflictMarkers(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
  })
  if (!info?.isFile()) return false
  const content = await readFile(path)
  if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return false
  return CONFLICT_MARKER_PATTERN.test(content.toString("utf8"))
}

/** Abandon the replayed plan-branch merge; a missing merge means the checkout moved, so this fails closed. */
async function abortConflictMerge(worktree: string): Promise<void> {
  await gitOk(worktree, ["merge", "--abort"])
}

/** A structural conflict blocker gets one architect owner without spending a developer retry. */
async function escalateConflictBlocker(context: TaskRunContext, evidence: string): Promise<false> {
  await abortConflictMerge(context.worktree)
  throwIfTerminal(
    await escalateTaskBlocker({ context, stage: "develop", accepted: false }, "develop", evidence),
  )
  return false
}

async function retryConflictImplementation(
  context: TaskRunContext,
  evidence: string,
): Promise<false> {
  await abortConflictMerge(context.worktree)
  throwIfTerminal(
    await retryTaskImplementation(
      { context, stage: "develop", accepted: false },
      "develop",
      evidence,
    ),
  )
  return false
}

/**
 * Build the replay context for one conflict. It shares the pool's task
 * statuses, so a failure recorded during replay is visible to the scheduler.
 */
async function replayTaskContext(
  deps: FactoryDeps,
  options: TaskRunOptions,
): Promise<TaskRunContext> {
  const { checkpoint, task, serialized, statuses } = options
  const tstate = checkpoint.tasks[task.id]
  return {
    deps,
    checkpoint,
    task,
    serialized,
    tstate,
    worktree: tstate.worktree,
    taskBranch: tstate.branch,
    statuses,
    developed: false,
    instructions: await collectInstructionFiles(tstate.worktree, task.touches),
  }
}

/** Conflict edits invalidate prior proof and acceptance; a fresh reviewer must judge the merged tree. */
async function verifyConflictReplay(context: TaskRunContext): Promise<void> {
  try {
    await verifyReplayRounds({ context, stage: "gate", accepted: false })
  } finally {
    await removeDeveloper(context)
  }
}

/**
 * Drive the conflict-resolved tree through fresh gates and review on its own
 * replay state, so a lost replay session restarts only that inner stage rather
 * than the outer landing whose accepted snapshot the resolution superseded.
 */
async function verifyReplayRounds(state: TaskDriveState): Promise<void> {
  if (state.stage === "land") return
  const { deps } = state.context
  const progress = await advanceTaskWithSessionRecovery(
    state,
    "Verify and repair the merged task without repeating failed approaches.",
    deps.taskSignal ?? deps.signal,
  )
  throwIfTerminal(progress)
  return verifyReplayRounds(state)
}

type IntegrationRound =
  | { kind: "accept"; detail?: string; followUps?: Finding[] }
  | { kind: "stop" }
  | { kind: "blocked"; detail: string }
  | { kind: "retry"; detail: string }
  | { kind: "amend"; detail: string }
  | {
      kind: "fix"
      changed: boolean
      detail: string
      /** Review finding count; absent for gate or record-repair rounds. */
      findings?: number
      /** False when the review produced no valid/complete verdict, never progress. */
      complete?: boolean
    }

/**
 * An accepted integration names its closing round and the minor findings it
 * accepted as follow-ups, which the host records durably at landing; a
 * refusal names its cause.
 */
type IntegrationOutcome =
  | { ok: true; rounds: number; followUps: Finding[] }
  | { ok: false; detail: string }

/** The accepted branch of {@link IntegrationOutcome} that completion records and landing consume. */
type IntegrationAcceptance = Extract<IntegrationOutcome, { ok: true }>

/** Persisted integration-loop progress; {@link integrationReview} always initializes it. */
type IntegrationProgress = NonNullable<Checkpoint["integration"]>

/** One integration round's inputs, carrying the loop's initialized progress record. */
interface IntegrationRoundOptions {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  round: number
  failures: { previous?: string }
  progress: IntegrationProgress
}

/** Reject before another expensive round when the ceiling or convergence budget is spent. */
function integrationBudgetFailure(
  progress: IntegrationProgress,
  noProgressCap: number,
  ceiling: number,
): IntegrationOutcome | undefined {
  if (progress.rounds >= ceiling) {
    return {
      ok: false,
      detail: `reached the ${ceiling}-round integration ceiling at ${progress.rounds} round(s) without ACCEPT; a fresh invocation does not reset this bound`,
    }
  }
  if (progress.stalled >= noProgressCap) {
    return {
      ok: false,
      detail: `no integration review progress in ${progress.stalled} consecutive round(s) after ${progress.rounds} total round(s)${progress.lastFindings === undefined ? "" : `; best review finding count was ${progress.lastFindings}`}; failing closed instead of retrying`,
    }
  }
  return undefined
}

/** A round is progress only when its fix commits and a complete review finds strictly fewer issues. */
function applyRoundProgress(
  progress: IntegrationProgress,
  result: Extract<IntegrationRound, { kind: "fix" }>,
): boolean {
  if (result.complete === false) return false
  // Gate/record repair commits are not review convergence: only a complete
  // review with strictly fewer findings may reset the no-progress budget.
  if (result.findings === undefined) return false
  if (!result.changed) return false
  if (progress.lastFindings !== undefined && result.findings >= progress.lastFindings) return false
  progress.lastFindings = result.findings
  return true
}

/** Persist a round outcome; undefined means the loop may run the next round. */
async function settleIntegrationRound(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  progress: IntegrationProgress
  result: IntegrationRound
  round: number
}): Promise<IntegrationOutcome | undefined> {
  const { deps, checkpoint, progress, result, round } = options
  if (result.kind === "retry") {
    // A review without a valid verdict is a delivery failure, not a code
    // finding. Retry the same round without advancing the round budget.
    progress.reviewRecoveries = (progress.reviewRecoveries ?? 0) + 1
    progress.lastDetail = result.detail
    await saveCheckpoint(deps.root, checkpoint)
    if (progress.reviewRecoveries > MAX_REVIEW_RECOVERIES) {
      return {
        ok: false,
        detail: `${result.detail}; no valid independent verdict after ${progress.reviewRecoveries} attempts, so no code fix can be justified`,
      }
    }
    return undefined
  }
  progress.reviewRecoveries = 0
  progress.rounds = round
  if (result.kind === "amend") {
    // An authorized contract change is neither a fix nor a failed review. It
    // consumes a round but not the no-progress review budget; the amended
    // contract must receive a complete fresh review, not a delta against it.
    progress.lastDetail = result.detail
    progress.reviewedHead = undefined
    await saveCheckpoint(deps.root, checkpoint)
    return undefined
  }
  if (result.kind === "accept") {
    progress.stalled = 0
    progress.lastDetail = result.detail
    await saveCheckpoint(deps.root, checkpoint)
    return { ok: true, rounds: round, followUps: result.followUps ?? [] }
  }
  if (result.kind === "stop") {
    await saveCheckpoint(deps.root, checkpoint)
    return {
      ok: false,
      detail: `stop requested at an integration round boundary (${stopCause(deps)})`,
    }
  }
  if (result.kind === "blocked") {
    progress.lastDetail = result.detail
    await saveCheckpoint(deps.root, checkpoint)
    return { ok: false, detail: result.detail }
  }
  progress.stalled = applyRoundProgress(progress, result) ? 0 : progress.stalled + 1
  progress.lastDetail = result.detail
  await saveCheckpoint(deps.root, checkpoint)
  return undefined
}

/**
 * Keep reviewing and fixing while rounds converge, so a plan reaches ACCEPT
 * without a fresh invocation; fail closed on repeated non-converging rounds.
 */
function integrationReview(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<IntegrationOutcome> {
  const { config } = deps
  const failures: { previous?: string } = {}
  const progress = checkpoint.integration ?? { rounds: 0, stalled: 0 }
  checkpoint.integration = progress
  const noProgressCap = Math.max(1, config.integrationReviewIterations)
  const ceiling = noProgressCap * INTEGRATION_ROUND_CEILING_FACTOR
  // Each review/fix round changes the tree judged by the next, so rounds run strictly in order.
  return repeatSequentially(async () => {
    const budget = integrationBudgetFailure(progress, noProgressCap, ceiling)
    if (budget) return budget
    const round = progress.rounds + 1
    let result: IntegrationRound
    try {
      result = await integrationReviewRound({
        deps,
        checkpoint,
        integrationWorktree,
        round,
        failures,
        progress,
      })
    } catch (error) {
      const recovered = await recoverLostIntegrationSession({
        deps,
        checkpoint,
        progress,
        round,
        error,
      })
      return recovered ?? REPEAT
    }
    progress.sessionRecoveries = 0
    const settled = await settleIntegrationRound({
      deps,
      checkpoint,
      progress,
      result,
      round,
    })
    return settled ?? REPEAT
  })
}

/**
 * A vanished role session is a host-state failure, not a rejected round. Keep
 * the round and finding budget intact, discard only the dead conversation, and
 * let the next iteration spawn fresh review/fix sessions. The restart count is
 * persisted and bounded so a recurring host deletion still fails closed.
 */
async function recoverLostIntegrationSession(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  progress: IntegrationProgress
  round: number
  error: unknown
}): Promise<IntegrationOutcome | undefined> {
  const { deps, checkpoint, progress, round, error } = options
  if (deps.signal?.aborted) throw error
  if (!isSessionLostError(error)) throw error
  const recoveries = (progress.sessionRecoveries ?? 0) + 1
  progress.sessionRecoveries = recoveries
  progress.lastDetail = `round ${round}: a role session disappeared; restarting the round in fresh sessions`
  deps.log(
    `integration round ${round}: ${progress.lastDetail} (${recoveries}/${MAX_ROLE_SESSION_RECOVERIES}): ${errorMessage(error)}`,
  )
  await saveCheckpoint(deps.root, checkpoint)
  if (recoveries <= MAX_ROLE_SESSION_RECOVERIES) return undefined
  return {
    ok: false,
    detail: `role sessions disappeared ${recoveries} consecutive times at round ${round} after all tasks were accepted; the host keeps deleting the run's session family, so a fresh invocation or a durable host session is required`,
  }
}

interface IntegrationGateSweep {
  gates: Gate[]
  results: GateResult[]
  outcome?: IntegrationRound
}

/** Announce the gate count before the sweep and seed its activity snapshot. */
async function beginIntegrationGates(
  deps: FactoryDeps,
  round: number,
  gates: Gate[],
  started: number,
): Promise<void> {
  await publishActivity(deps, {
    stage: "gates",
    label: "integration gates",
    completed: 0,
    total: gates.length,
    startedAt: started,
  })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration round ${round}: running ${gates.length} approved gate${gates.length === 1 ? "" : "s"} before independent review; host gates run sequentially and review subagents start only after they pass.`,
    { stage: "gate", round },
  )
}

/** Run one round's gates while keeping the invoking chat informed of real progress. */
async function runIntegrationGateSweep(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  round: number
  failures: { previous?: string }
}): Promise<IntegrationGateSweep> {
  const { deps, checkpoint, integrationWorktree, round, failures } = options
  const gates = integrationChecks(deps.plan, deps.config)
  const started = Date.now()
  await beginIntegrationGates(deps, round, gates, started)
  const before = await gateCheckoutState(integrationWorktree)
  const gateResults = await runGates(gates, integrationWorktree, deps.log, {
    signal: deps.signal,
    onProgress: integrationGateReporter(deps, round, started),
  })
  await publishActivity(deps, {
    stage: "gates",
    label: "integration gates",
    completed: gateResults.filter((result) => result.passed).length,
    total: gates.length,
    startedAt: started,
  })
  // Protected plan-record edits keep their dedicated repair route; any other
  // checkout change a gate made is judged next.
  if (await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)) {
    return {
      gates,
      results: gateResults,
      outcome: {
        kind: "fix",
        changed: false,
        detail: `round ${round}: repaired an unauthorized plan-record edit`,
      },
    }
  }
  const mutation = await gateCheckoutMutation(integrationWorktree, before, gates, gateResults)
  if (mutation && "blocked" in mutation) {
    return { gates, results: gateResults, outcome: { kind: "blocked", detail: mutation.blocked } }
  }
  const results = mutation ? [...gateResults, mutation.result] : gateResults
  const outcome = await integrationGateRound({
    deps,
    integrationWorktree,
    round,
    gateResults: results,
    failures,
  })
  if (outcome) {
    const failedGate = gateResults.every((result) => result.passed)
      ? "checkout cleanliness"
      : (gates[gateResults.length - 1]?.name ?? "unknown gate")
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Integration round ${round}: gates stopped at ${failedGate} after ${formatDuration(Date.now() - started)}; ${outcome.kind === "blocked" ? "reporting a terminal blocker" : "starting a fix pass"}.`,
      { stage: "gate", round, gate: failedGate, passed: false },
    )
    return { gates, results, outcome }
  }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration gates passed: ${gates.length}/${gates.length} in ${formatDuration(Date.now() - started)}; starting independent review.`,
    { stage: "gate", round, passed: true },
  )
  return { gates, results }
}

/** The integration checkout's identity before a gate sweep, so gate side effects are attributable. */
interface GateCheckoutState {
  head: string
  branch: string
  clean: boolean
  snapshot: string
}

// Sequential Git reads, so concurrent status refreshes never contend for the index lock.
async function gateCheckoutState(worktree: string): Promise<GateCheckoutState> {
  const head = await revParse(worktree, "HEAD")
  const branch = (await gitOk(worktree, ["branch", "--show-current"])).trim()
  const clean = await statusClean(worktree)
  const snapshot = await checkoutSnapshot(worktree)
  return { head, branch, clean, snapshot }
}

/**
 * Gates may write only ignored output. When a sweep changed project files or
 * Git state, a formerly clean checkout is restored exactly, so the byproducts
 * can never be blamed on a reviewer or committed by a fix pass, and the
 * mutation becomes a failed gate result whose fingerprint (the changed paths)
 * makes a repeat after a corrective pass terminal. A mutation the host cannot
 * separate from pre-existing edits, or cannot undo, blocks immediately.
 */
async function gateCheckoutMutation(
  worktree: string,
  before: GateCheckoutState,
  gates: Gate[],
  results: GateResult[],
): Promise<{ result: GateResult } | { blocked: string } | undefined> {
  const head = await revParse(worktree, "HEAD")
  if (head === before.head && (await checkoutSnapshot(worktree)) === before.snapshot) return
  const status = await gitOk(worktree, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--no-renames",
  ])
  const paths = status.split("\n").filter(Boolean).toSorted(compareCodeUnits)
  const ran = gates
    .slice(0, results.length)
    .map((gate) => `'${gate.name}'`)
    .join(", ")
  const moved =
    head === before.head ? "" : `; HEAD moved ${before.head.slice(0, 10)} -> ${head.slice(0, 10)}`
  const detail = `integration gate(s) ${ran} changed project files or Git state; gates may write only ignored output${moved}\nChanged paths:\n${paths.join("\n") || "(none listed; index or HEAD changed)"}`
  if (!(before.clean && (await restoreGateCheckout(worktree, before)))) {
    return {
      blocked: `${detail}\nThe host could not restore the pre-gate checkout, so gate byproducts cannot be separated from product edits; refusing review and fix passes.`,
    }
  }
  return {
    result: {
      passed: false,
      output: `${detail}\nThe host discarded these byproducts; make the gate write only ignored output (or stop it modifying the checkout) without weakening the gate.`,
      fingerprint: createHash("sha256")
        .update(`${moved}\0${paths.join("\0")}`)
        .digest("hex"),
    },
  }
}

/** Return a formerly clean integration checkout to its recorded branch and commit; true only when verified identical. */
async function restoreGateCheckout(worktree: string, before: GateCheckoutState): Promise<boolean> {
  if (!before.branch) return false
  try {
    await gitOk(worktree, ["checkout", "--force", before.branch])
    await gitOk(worktree, ["reset", "--hard", before.head])
    // Without -x, ignored dependency and build output survives.
    await gitOk(worktree, ["clean", "-fd"])
    const after = await gateCheckoutState(worktree)
    return after.head === before.head && after.snapshot === before.snapshot
  } catch {
    return false
  }
}

/** One progress report: its activity snapshot, whether it is final, and its chat milestone. */
interface ThrottledReport {
  activity: ActivityInput
  final: boolean
  milestone: (
    activity: FactoryActivity,
    now: number,
  ) => {
    text: string
    metadata: Record<string, string | number | boolean | null>
  }
}

/**
 * Publish every progress snapshot, but post a chat milestone only for the
 * first and final reports and at most once per
 * {@link INTEGRATION_MILESTONE_INTERVAL_MS} between them. Delivery failures
 * never interrupt the host work being reported.
 */
function throttledReporter<T>(
  deps: FactoryDeps,
  describe: (progress: T) => ThrottledReport,
): (progress: T) => void {
  let last = 0
  return (progress) => {
    const now = Date.now()
    const report = describe(progress)
    const activity = factoryActivity(report.activity)
    ignoreRejection(writeFactoryActivity(deps.root, deps.plan.slug, activity))
    if (!report.final && now - last < INTEGRATION_MILESTONE_INTERVAL_MS) return
    last = now
    const { text, metadata } = report.milestone(activity, now)
    ignoreRejection(roleMilestone(deps.api, deps.invokingSessionID, text, metadata))
  }
}

/** Publish live review counts and a throttled chat milestone with the current ETA. */
function integrationReviewReporter(
  deps: FactoryDeps,
  round: number,
  started: number,
): (progress: IntegrationReviewProgress) => void {
  return throttledReporter(deps, (progress: IntegrationReviewProgress) => {
    const label = progress.label === "batch" ? "review batch" : progress.label
    return {
      activity: {
        stage: "review",
        label,
        completed: progress.completed,
        total: progress.total,
        startedAt: started,
      },
      final: progress.completed >= progress.total,
      milestone: (activity, now) => ({
        text: `Integration review ${progress.completed}/${progress.total} ${label} · ${formatRemaining(activity, now)}.`,
        metadata: {
          stage: "review",
          round,
          completed: progress.completed,
          total: progress.total,
        },
      }),
    }
  })
}

/** Throttle gate progress to one chat milestone every interval, plus the first and last gate. */
function integrationGateReporter(
  deps: FactoryDeps,
  round: number,
  started: number,
): (progress: GateProgress) => void {
  return throttledReporter(deps, (progress: GateProgress) => ({
    activity: {
      stage: "gates",
      label: progress.gate.name,
      completed: Math.max(0, progress.index - 1),
      total: progress.total,
      startedAt: started,
    },
    final: progress.index >= progress.total,
    milestone: (activity, now) => ({
      text: `Integration gates ${progress.index}/${progress.total} — ${progress.gate.name} (${formatDuration(now - started)} elapsed · ${formatRemaining(activity, now)}).`,
      metadata: {
        stage: "gate",
        round,
        gate: progress.gate.name,
        index: progress.index,
        total: progress.total,
      },
    }),
  }))
}

async function integrationReviewRound(options: IntegrationRoundOptions): Promise<IntegrationRound> {
  const { deps, checkpoint, integrationWorktree, round, failures, progress } = options
  if (await runStopRequested(deps)) {
    return { kind: "stop" }
  }
  await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)
  const sweep = await runIntegrationGateSweep({
    deps,
    checkpoint,
    integrationWorktree,
    round,
    failures,
  })
  if (sweep.outcome) return sweep.outcome
  const gatesOutput = sweep.results.map((result) => result.output).join("\n")
  const reviewed = await checkedIntegrationVerdict(options, gatesOutput)
  if (reviewed.kind === "stop") return { kind: "stop" }
  if (reviewed.kind === "changed") return changedReviewCheckout(round)
  if (reviewed.kind === "blocked") return reviewed
  const verdict = reviewed.verdict
  if (verdict?.verdict === "ACCEPT") {
    deps.log(`integration round ${round}: ACCEPT`)
    return { kind: "accept" }
  }
  if (verdict === null) return retryIntegrationReview(deps, round)
  // A bare REJECT still blocks: a reviewer that supplies no actionable finding
  // cannot be treated as an accepted minor-only result.
  const findings = verdict.findings.length
    ? verdict.findings
    : [
        {
          title: "integration reviewer rejected the scope without actionable findings",
          severity: "blocker" as const,
        },
      ]
  const blocking = blockingFindings(findings)
  if (blocking.length === 0) return acceptMinorFindings(deps, round, findings)
  const protectedRecord = await protectedRecordBlock({
    deps,
    checkpoint,
    integrationWorktree,
    round,
    blocking,
    progress,
  })
  if (protectedRecord) return protectedRecord
  return await integrationFixPass(options, findings, blocking)
}

/**
 * Send a rejected review's blocking findings to one fix pass. The in-flight
 * action is persisted first so a thrown fix-pass failure still names this
 * round's review rather than an earlier settled round.
 */
async function integrationFixPass(
  options: IntegrationRoundOptions,
  findings: Finding[],
  blocking: Finding[],
): Promise<IntegrationRound> {
  const { deps, checkpoint, integrationWorktree, round, progress } = options
  const minor = findings.length - blocking.length
  deps.log(
    `integration round ${round}: REJECT with ${blocking.length} blocking finding(s) (${minor} minor recorded), running a fix pass`,
  )
  const rejected = `round ${round}: review rejected ${blocking.length} blocking finding(s) (${minor} minor recorded)`
  progress.lastDetail = `${rejected}; fix pass running`
  await saveCheckpoint(deps.root, checkpoint)
  const changed = await integrationFix(deps, { integrationWorktree, findings: blocking, round })
  return {
    kind: "fix",
    changed,
    findings: blocking.length,
    complete: true,
    detail: `${rejected}; fix pass ${changed ? "committed changes" : "made no product change"}`,
  }
}

/** A reviewer that mutated its checkout invalidates the snapshot without a code fix. */
function changedReviewCheckout(round: number): IntegrationRound {
  return {
    kind: "fix",
    changed: false,
    detail: `round ${round}: reviewer changed its checkout; a fresh review is required`,
  }
}

/** A review without a verdict is a delivery failure; retry the same head without a blind fix. */
function retryIntegrationReview(deps: FactoryDeps, round: number): IntegrationRound {
  deps.log(
    `integration round ${round}: review produced no valid verdict; retrying without a code change`,
  )
  return {
    kind: "retry",
    detail: `round ${round}: review produced no valid verdict; retrying the same head without a blind fix`,
  }
}

/** Escalate a protected-record finding once to an owner-authorized plan amendment architect. */
async function protectedRecordBlock(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  round: number
  blocking: Finding[]
  progress: IntegrationProgress
}): Promise<IntegrationRound | undefined> {
  const { deps, checkpoint, integrationWorktree, round, blocking, progress } = options
  const finding = blocking.find((candidate) =>
    findingTouchesPlanRecord(candidate, deps.plan.relPath),
  )
  if (!finding) return undefined
  if ((progress.amendmentAttempts ?? 0) >= MAX_PLAN_AMENDMENT_ATTEMPTS) {
    return blockedPlanAmendment(
      deps,
      round,
      finding,
      "the run already spent its one owner-authorized amendment escalation",
    )
  }
  const approved = approvedPlanRef(checkpoint)
  if (!(await approvedAuthorizationExists(integrationWorktree, deps.plan, approved))) {
    // Absent authorization fails closed without spending an architect session.
    return blockedPlanAmendment(
      deps,
      round,
      finding,
      `the approved plan revision ${approved.slice(0, 10)} has no owner authorization record at ${planAuthorizationRelPath(deps.plan)}`,
    )
  }
  const escalation = `round ${round}: review requires a protected plan-record change (${finding.title}); escalating one owner-authorized amendment to the architect`
  progress.amendmentAttempts = (progress.amendmentAttempts ?? 0) + 1
  // Persist the in-flight action so a thrown amendment failure still names it.
  progress.lastDetail = escalation
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(escalation)
  await roleMilestone(deps.api, deps.invokingSessionID, escalation, {
    stage: "review",
    round,
    protectedRecord: true,
    amendment: true,
  })
  const amended = await amendApprovedPlan({
    deps,
    checkpoint,
    integrationWorktree,
    round,
    finding,
  })
  if (amended.rejected) return blockedPlanAmendment(deps, round, finding, amended.rejected)
  if (amended.changed) {
    return {
      kind: "amend",
      detail: `round ${round}: architect recorded an owner-authorized plan-record amendment for "${finding.title}"; fresh gates and independent review follow`,
    }
  }
  return blockedPlanAmendment(
    deps,
    round,
    finding,
    `the architect made no authorized plan-record change${amended.report.trim() ? `: ${amended.report.slice(0, MAX_ROLE_SUMMARY_CHARACTERS)}` : ""}`,
  )
}

/** Leave the plan untouched and require a stopped-run repair with the missing owner authorization. */
async function blockedPlanAmendment(
  deps: FactoryDeps,
  round: number,
  finding: Finding,
  reason: string,
): Promise<IntegrationRound> {
  const detail = `round ${round}: review requires a protected plan-record change (${finding.title}); ${reason}; authorized stopped-run repair is required instead of another integration fix`
  deps.log(detail)
  await roleMilestone(deps.api, deps.invokingSessionID, detail, {
    stage: "review",
    round,
    protectedRecord: true,
  })
  return { kind: "blocked", detail }
}

/** The plan owner's authorization record, relative to the repository root. */
function planAuthorizationRelPath(plan: Pick<Plan, "relPath">): string {
  return `${plan.relPath}/${AUTHORIZATION_RECORD}`
}

/** The plan owner's authorization record inside one checkout. */
function planAuthorizationPath(worktree: string, plan: Pick<Plan, "relPath">): string {
  return join(worktree, plan.relPath, AUTHORIZATION_RECORD)
}

/**
 * Whether the approved plan revision already carries a non-blank owner
 * authorization record. Only the plan owner, through host-owned approval or
 * stopped-run repair, can establish it; an amendment architect never can.
 */
async function approvedAuthorizationExists(
  worktree: string,
  plan: Pick<Plan, "relPath">,
  approvedRef: string,
): Promise<boolean> {
  const record = await git(worktree, ["show", `${approvedRef}:${planAuthorizationRelPath(plan)}`])
  return record.code === 0 && record.stdout.trim() !== ""
}

/** An amendment architect's result; `rejected` names a refused edit that was discarded uncommitted. */
interface PlanAmendmentResult {
  changed: boolean
  report: string
  rejected?: string
}

/**
 * Run one architect in the integration checkout and commit only an authorized
 * plan-record change. The owner authorization record is read-only: any edit to
 * it discards the whole uncommitted amendment and leaves the approved revision
 * where it was.
 */
function amendApprovedPlan(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  round: number
  finding: Finding
}): Promise<PlanAmendmentResult> {
  const { deps, checkpoint, integrationWorktree, round, finding } = options
  const { api, plan, config, invokingSessionID, log } = deps
  const archModel = resolvedRoleModel(config, "architect")
  const packet = planAmendmentPacket({
    planRelPath: plan.relPath,
    round,
    finding,
    authorizationPath: planAuthorizationPath(integrationWorktree, plan),
  })
  assertIntegrationPacket(packet)
  // A vanished amendment architect is replaced with the same finding.
  return repeatSequentially(async (attempt) => {
    const head = await revParse(integrationWorktree, "HEAD")
    const sessionId = await spawnTrackedSession(deps, {
      parentID: invokingSessionID,
      title: `Architect: plan amendment — round ${round}`,
      directory: integrationWorktree,
      agent: "build",
      permissions: architectVerificationRules(),
      model: archModel,
      verification: integrationChecks(plan, config),
      unrestrictedVerification: true,
    })
    try {
      const report = await promptAndExtract(api, sessionId, packet, {
        retries: config.agentRetries,
        backoffMs: config.agentRetryBackoffMs,
        signal: deps.signal,
      })
      return await settlePlanAmendment(
        { deps, checkpoint, integrationWorktree, round },
        head,
        report,
      )
    } catch (error) {
      if (!isRecoverableRoleSession(error) || attempt >= MAX_ROLE_SESSION_RECOVERIES) throw error
      log(
        `Factory ${plan.slug}: plan amendment architect session ${error instanceof SessionNoReplyError ? "produced no assistant reply" : "disappeared"} (${attempt + 1}/${MAX_ROLE_SESSION_RECOVERIES}); starting a fresh architect with the same finding`,
      )
      return REPEAT
    } finally {
      await finishTrackedSession(deps, invokingSessionID, sessionId)
    }
  })
}

/**
 * Judge an amendment architect's finished turn against the host boundaries:
 * HEAD must not move, edits must stay inside the plan record, and the owner
 * authorization record must be untouched; only then does the host commit the
 * change and move the approved plan revision to it.
 */
async function settlePlanAmendment(
  options: {
    deps: FactoryDeps
    checkpoint: Checkpoint
    integrationWorktree: string
    round: number
  },
  head: string,
  report: string,
): Promise<PlanAmendmentResult> {
  const { deps, checkpoint, integrationWorktree, round } = options
  const { plan } = deps
  if ((await revParse(integrationWorktree, "HEAD")) !== head) {
    throw new Error("Plan amendment architect moved HEAD; only the host commits amendments")
  }
  await assertOnlyPlanRecordChanges(integrationWorktree, plan.relPath)
  if (await authorizationRecordChanged(integrationWorktree, plan)) {
    await restorePlanRecord(integrationWorktree, plan.relPath)
    return {
      changed: false,
      report,
      rejected: `the architect edited the read-only owner authorization record ${planAuthorizationRelPath(plan)}, so the amendment was discarded uncommitted`,
    }
  }
  const changed = await commitPlanAmendment(integrationWorktree, plan.relPath, round)
  if (changed) {
    checkpoint.planApproved = await revParse(integrationWorktree, "HEAD")
    await saveCheckpoint(deps.root, checkpoint)
  }
  return { changed, report }
}

/** Whether the checkout's owner authorization record differs from HEAD in any way, staged or not. */
async function authorizationRecordChanged(
  worktree: string,
  plan: Pick<Plan, "relPath">,
): Promise<boolean> {
  const status = await gitOk(worktree, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=all",
    "--",
    planAuthorizationRelPath(plan),
  ])
  return status !== ""
}

/**
 * A plan amendment may not smuggle in implementation or evidence edits. Paths
 * are read NUL-delimited and untrimmed, so quoted or whitespace-bearing names
 * are judged literally rather than as Git's display form.
 */
async function assertOnlyPlanRecordChanges(worktree: string, planRelPath: string): Promise<void> {
  const [modified, untracked] = await Promise.all([
    gitOk(worktree, ["diff", "--name-only", "-z", "HEAD"]),
    gitOk(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ])
  const outside = [...modified.split("\0"), ...untracked.split("\0")]
    .filter(Boolean)
    .filter((path) => path !== planRelPath && !path.startsWith(`${planRelPath}/`))
  if (outside.length > 0) {
    throw new Error(
      `Plan amendment architect changed paths outside the plan record: ${outside.join(", ")}`,
    )
  }
}

/** Commit the architect's plan-record change and report whether the approved revision moved. */
async function commitPlanAmendment(
  worktree: string,
  planRelPath: string,
  round: number,
): Promise<boolean> {
  await gitOk(worktree, ["add", "-A", "--", planRelPath])
  const staged = await gitOk(worktree, ["diff", "--cached", "--name-only", "--", planRelPath])
  if (staged.trim() === "") return false
  await gitOk(worktree, [
    "commit",
    "--only",
    "-m",
    `docs(plan): record owner-authorized amendment for round ${round}`,
    "--",
    planRelPath,
  ])
  return true
}

/** A finding that names the protected plan record cannot be fixed by an integration role. */
function findingTouchesPlanRecord(finding: Finding, planRelPath: string): boolean {
  return [finding.file, finding.note].some(
    (text) => typeof text === "string" && text.includes(planRelPath),
  )
}

/**
 * Close the plan over minor observations; they are follow-ups, not blockers,
 * and travel with the acceptance so the host records them in the plan's
 * STATUS.md run entry and the landing commit.
 */
async function acceptMinorFindings(
  deps: FactoryDeps,
  round: number,
  findings: Finding[],
): Promise<IntegrationRound> {
  const count = findings.length
  const detail = `round ${round}: accepted with ${count} minor finding(s) recorded as follow-ups`
  deps.log(detail)
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration review accepted with ${count} minor finding(s) recorded as follow-ups in the plan's STATUS.md and landing commit.`,
    { stage: "review", round, minorFindings: count },
  )
  return { kind: "accept", detail, followUps: compactFindings(findings) }
}

type CheckedVerdict =
  | { kind: "stop" }
  | { kind: "changed" }
  | { kind: "blocked"; detail: string }
  | { kind: "verdict"; verdict: Verdict | null }

/** Run the gate group and one gate fix pass; undefined means gates passed cleanly. */
async function integrationGateRound(options: {
  deps: FactoryDeps
  integrationWorktree: string
  round: number
  gateResults: GateResult[]
  failures: { previous?: string }
}): Promise<IntegrationRound | undefined> {
  const { deps, integrationWorktree, round, gateResults, failures } = options
  if (!gateResults.some((result) => !result.passed)) {
    failures.previous = undefined
    return undefined
  }
  const blocker = gateBlocker(gateResults, failures.previous)
  failures.previous = gateResults.find((result) => !result.passed)?.fingerprint
  if (blocker) return { kind: "blocked", detail: blocker }
  deps.log(`integration round ${round}: gates failed on the plan branch, running a fix pass`)
  const changed = await integrationFix(deps, {
    integrationWorktree,
    findings: [
      {
        title: "gates failed on the plan branch",
        severity: "blocker",
        note: gateResults.map((result) => result.output).join("\n"),
      },
    ],
    round,
  })
  return {
    kind: "fix",
    changed,
    detail: `round ${round}: gates failed; fix pass ${changed ? "committed changes" : "made no product change"}`,
  }
}

async function checkedIntegrationVerdict(
  options: IntegrationRoundOptions,
  gatesOutput: string,
): Promise<CheckedVerdict> {
  const { deps, checkpoint, integrationWorktree, progress, round } = options
  // Review pins a committed head: a dirty checkout here is host or gate state,
  // never a reviewer mutation, and must not reach a reviewer or a fix commit.
  if (!(await statusClean(integrationWorktree))) {
    return {
      kind: "blocked",
      detail: `round ${round}: the integration checkout was not clean after its gates passed, before any reviewer started; refusing to pin a review or commit uncommitted changes the host did not author`,
    }
  }
  const reviewedHead = await revParse(integrationWorktree, "HEAD")
  const snapshot = await checkoutSnapshot(integrationWorktree)
  const reviewBase = progress.reviewedHead ?? checkpoint.base
  const incremental = reviewBase !== checkpoint.base
  const hasDelta = reviewBase !== reviewedHead
  let verdict: Verdict | null = { verdict: "ACCEPT", findings: [] }
  if (hasDelta) {
    const delta = await runDeltaReview(options, {
      reviewBase,
      reviewedHead,
      snapshot,
      gatesOutput,
      previousFindings: progress.openFindings ?? [],
    })
    if ("kind" in delta) return delta
    verdict = delta.verdict
  }
  const changed = await verifyReadOnlyReview(options, reviewedHead, snapshot)
  if (changed) return changed
  if (verdict !== null) {
    progress.reviewedHead = reviewedHead
    // A skipped delta is an unchanged head: retain the open findings until
    // the final whole-plan review has actually verified them.
    if (hasDelta)
      progress.openFindings = verdict.verdict === "REJECT" ? compactFindings(verdict.findings) : []
    await saveCheckpoint(deps.root, checkpoint)
  }
  if (incremental && deltaClearsForFinalReview(verdict)) {
    return completeIncrementalReview({
      options,
      reviewedHead,
      snapshot,
      gatesOutput,
      progress,
    })
  }
  return { kind: "verdict", verdict }
}

/**
 * Whether an incremental delta verdict may proceed to the fresh final
 * whole-plan review: an ACCEPT, or a REJECT whose findings are all minor. A
 * delta covers only the fix-pass changes, so neither may close the plan by
 * itself; a bare REJECT without findings, or any blocking finding, still
 * blocks and goes to a fix pass instead.
 */
function deltaClearsForFinalReview(verdict: Verdict | null): verdict is Verdict {
  if (verdict === null) return false
  if (verdict.verdict === "ACCEPT") return true
  return verdict.findings.length > 0 && blockingFindings(verdict.findings).length === 0
}

/** Review only the delta since the last complete review; the initial round remains exhaustive. */
async function runDeltaReview(
  options: IntegrationRoundOptions,
  input: {
    reviewBase: string
    reviewedHead: string
    snapshot: string
    gatesOutput: string
    previousFindings: Finding[]
  },
): Promise<{ verdict: Verdict | null } | { kind: "stop" }> {
  const { deps, checkpoint, integrationWorktree, round } = options
  const { reviewBase, reviewedHead, snapshot, gatesOutput, previousFindings } = input
  const review = await integrationReviewPacket({
    ...options,
    worktree: integrationWorktree,
    gatesOutput,
    base: reviewBase,
    head: reviewedHead,
    previousFindings,
    scopeNote:
      reviewBase === checkpoint.base
        ? undefined
        : `Incremental delta review: prior independent reviews covered ${checkpoint.base.slice(0, 10)}..${reviewBase.slice(0, 10)}; this round reviews only ${reviewBase.slice(0, 10)}..${reviewedHead.slice(0, 10)} after a fix pass. Verify every open finding below and inspect actual source for interactions with the previously reviewed code.`,
  })
  const reviewStarted = Date.now()
  await publishActivity(deps, {
    stage: "review",
    label: "independent review",
    completed: 0,
    total: 1,
    startedAt: reviewStarted,
  })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration review round ${round}: starting an independent ${reviewBase === checkpoint.base ? "complete" : "incremental delta"} review of ${reviewBase.slice(0, 10)}..${reviewedHead.slice(0, 10)} (${Buffer.byteLength(review.packet)} packet bytes).`,
    { stage: "review", round },
  )
  try {
    const verdict = await boundedIntegrationReview(
      boundedReviewOptions(deps, {
        packet: review.packet,
        base: reviewBase,
        head: reviewedHead,
        worktree: integrationWorktree,
        progress: integrationReviewReporter(deps, round, reviewStarted),
      }),
      (request) => judgeIntegrationScope(options, reviewedHead, snapshot, request),
    )
    return { verdict }
  } catch (error) {
    if (await runStopRequested(deps)) return { kind: "stop" }
    if (!(error instanceof IntegrationReviewChangedError)) throw error
    return { verdict: null }
  }
}

/** Confirm no reviewer mutated the pinned integration checkout before recording its verdict. */
async function verifyReadOnlyReview(
  options: IntegrationRoundOptions,
  reviewedHead: string,
  snapshot: string,
): Promise<CheckedVerdict | undefined> {
  const { deps, checkpoint, integrationWorktree, round } = options
  if (await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)) {
    return { kind: "changed" }
  }
  if (
    (await revParse(integrationWorktree, "HEAD")) === reviewedHead &&
    (await statusClean(integrationWorktree)) &&
    (await checkoutSnapshot(integrationWorktree)) === snapshot
  )
    return undefined
  await integrationFix(deps, {
    integrationWorktree,
    round,
    findings: [
      {
        title:
          "Read-only integration reviewer changed the checkout; rerun gates and independent review",
        severity: "blocker",
      },
    ],
  })
  return { kind: "changed" }
}

/**
 * Close an incremental round with a fresh final whole-plan review. Its
 * instruction files are always collected over the whole plan range, so
 * collateral paths changed in earlier rounds keep their instructions even
 * though the last delta review never saw them.
 */
async function completeIncrementalReview(input: {
  options: IntegrationRoundOptions
  reviewedHead: string
  snapshot: string
  gatesOutput: string
  progress: IntegrationProgress
}): Promise<CheckedVerdict> {
  const { options, reviewedHead, snapshot, gatesOutput, progress } = input
  const { deps, checkpoint, integrationWorktree, round } = options
  try {
    const final = await finalIntegrationVerdict({
      options,
      reviewedHead,
      snapshot,
      gatesOutput,
      instructions: await collectReviewInstructions(
        integrationWorktree,
        deps.plan,
        checkpoint.base,
        reviewedHead,
      ),
    })
    if (final) {
      progress.openFindings = final.verdict === "REJECT" ? compactFindings(final.findings) : []
      await saveCheckpoint(deps.root, checkpoint)
    }
    return { kind: "verdict", verdict: final }
  } catch (error) {
    if (await runStopRequested(deps)) return { kind: "stop" }
    if (!(error instanceof IntegrationReviewChangedError)) throw error
    await integrationFix(deps, {
      integrationWorktree,
      round,
      findings: [
        {
          title:
            "Read-only final integration reviewer changed the checkout; rerun gates and independent review",
          severity: "blocker",
        },
      ],
    })
    return { kind: "changed" }
  }
}

class IntegrationReviewChangedError extends Error {}
class IntegrationReviewStoppedError extends Error {}

async function judgeIntegrationScope(
  options: IntegrationRoundOptions,
  head: string,
  snapshot: string,
  request: IntegrationReviewRequest,
): Promise<IntegrationDecision | null> {
  const { deps, integrationWorktree, round } = options
  if (await runStopRequested(deps)) throw new IntegrationReviewStoppedError()
  await assertIntegrationSnapshot(integrationWorktree, head, snapshot)
  const worktree = request.directory ?? integrationWorktree
  deps.log(
    `Integration review round ${round}${request.label ? `: ${request.label}` : ""}; ${Buffer.byteLength(request.packet)} UTF-8 packet bytes`,
  )
  let decision: IntegrationDecision | null
  try {
    decision = await integrationVerdict({
      deps,
      worktree,
      round,
      packet: request.packet,
      label: request.label,
      id: request.id,
    })
    if (!(await statusClean(worktree)))
      throw new IntegrationReviewChangedError(
        "Integration reviewer changed its isolated review checkout",
      )
  } finally {
    await assertIntegrationSnapshot(integrationWorktree, head, snapshot)
  }
  if (await runStopRequested(deps)) throw new IntegrationReviewStoppedError()
  return decision
}

async function assertIntegrationSnapshot(
  worktree: string,
  head: string,
  snapshot: string,
): Promise<void> {
  if (
    (await revParse(worktree, "HEAD")) !== head ||
    !(await statusClean(worktree)) ||
    (await checkoutSnapshot(worktree)) !== snapshot
  )
    throw new IntegrationReviewChangedError("Integration reviewer changed the pinned checkout")
}

async function integrationReviewPacket(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  worktree: string
  round: number
  gatesOutput: string
  base: string
  head: string
  previousFindings?: Finding[]
  scopeNote?: string
}): Promise<{ packet: string }> {
  const { deps, worktree, round, gatesOutput, base, head, previousFindings, scopeNote } = options
  const { plan, config, log } = deps
  const instructions = await collectReviewInstructions(worktree, plan, base, head)
  const model = resolvedRoleModel(config, "architect")
  log(
    `Factory ${plan.slug}: integration review round ${round} — a fresh read-only subagent on ${model} judges ${base.slice(0, 10)}..${head.slice(0, 10)}`,
  )
  const packet = integrationBriefPacket({
    plan,
    root: worktree,
    worktree,
    base,
    head,
    instructions,
    gatesOutput,
    diff: await diffOmittingLockfiles(worktree, base, head),
    previousFindings,
    scopeNote,
  })
  return { packet }
}

/** Instructions relevant to the complete reviewed plan plus every changed path. */
async function collectReviewInstructions(
  worktree: string,
  plan: Plan,
  base: string,
  head: string,
): Promise<InstructionFiles> {
  const changedPaths = (await gitOk(worktree, ["diff", "--name-only", "-z", base, head]))
    .split("\0")
    .filter(Boolean)
  return collectInstructionFiles(worktree, [
    ...plan.tasks.flatMap((task) => task.touches),
    ...changedPaths,
  ])
}

/**
 * Close an incremental round with a fresh whole-plan review. The reviewer gets
 * every acceptance criterion and the actual final checkout, not the full diff,
 * so unchanged files are not re-read through a redundant batch partition.
 */
async function finalIntegrationVerdict(input: {
  options: IntegrationRoundOptions
  reviewedHead: string
  snapshot: string
  gatesOutput: string
  instructions: InstructionFiles
}): Promise<IntegrationDecision | null> {
  const { options, reviewedHead, snapshot, gatesOutput, instructions } = input
  const { deps, checkpoint, integrationWorktree, round, progress } = options
  const packet = integrationFinalReviewPacket({
    plan: deps.plan,
    root: integrationWorktree,
    worktree: integrationWorktree,
    base: checkpoint.base,
    head: reviewedHead,
    instructions,
    gatesOutput,
    previousFindings: progress.openFindings,
  })
  const id = createHash("sha256").update(packet).digest("hex")
  const started = Date.now()
  const reporter = integrationReviewReporter(deps, round, started)
  await publishActivity(deps, {
    stage: "review",
    label: "final whole-plan review",
    completed: 0,
    total: 1,
    startedAt: started,
  })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration review round ${round}: delta review raised no blocking finding; starting the fresh final whole-plan review at ${reviewedHead.slice(0, 10)}.`,
    { stage: "review", round },
  )
  const decision = await runFinalReviewDecision({
    options,
    packet,
    id,
    reviewedHead,
    snapshot,
    reporter,
  })
  await publishActivity(deps, {
    stage: "review",
    label: "final whole-plan review",
    completed: 1,
    total: 1,
    startedAt: started,
  })
  return decision
}

/**
 * Options shared by every bounded review of one pinned integration head: the
 * plan's owner authorization record, the run's review evidence directory, the
 * run signal and log, the worker cap, and disposable checkouts at that head.
 */
function boundedReviewOptions(
  deps: FactoryDeps,
  scope: {
    packet: string
    base: string
    head: string
    worktree: string
    progress: (progress: IntegrationReviewProgress) => void
  },
): Parameters<typeof boundedIntegrationReview>[0] {
  return {
    ...scope,
    authorizationPath: planAuthorizationPath(scope.worktree, deps.plan),
    evidenceRoot: join(slugDir(deps.root, deps.plan.slug), "reviews"),
    signal: deps.signal,
    log: deps.log,
    concurrency: deps.config.concurrency,
    isolate: (work) => isolatedCheckout(deps.root, scope.head, work),
  }
}

/** Use one direct final review unless its complete-plan packet needs bounded partitioning. */
function runFinalReviewDecision(input: {
  options: IntegrationRoundOptions
  packet: string
  id: string
  reviewedHead: string
  snapshot: string
  reporter: (progress: IntegrationReviewProgress) => void
}): Promise<IntegrationDecision | null> {
  const { options, packet, id, reviewedHead, snapshot, reporter } = input
  const { deps, checkpoint, integrationWorktree } = options
  if (Buffer.byteLength(packet) > MAX_INTEGRATION_PACKET_BYTES) {
    deps.log(
      `Factory ${deps.plan.slug}: final complete-plan review packet is large; using bounded partition`,
    )
    return boundedIntegrationReview(
      boundedReviewOptions(deps, {
        packet,
        base: checkpoint.base,
        head: reviewedHead,
        worktree: integrationWorktree,
        progress: (progress) => reporter({ ...progress, label: "final whole-plan review" }),
      }),
      (request) => judgeIntegrationScope(options, reviewedHead, snapshot, request),
    )
  }
  return judgeIntegrationScope(options, reviewedHead, snapshot, {
    packet: `${packet}\n${integrationReceiptInstructions(id)}`,
    label: "final complete-plan review",
    id,
    directory: integrationWorktree,
  })
}

/** Obtain an independent integration decision with one format retry and configured-session cleanup. */
function integrationVerdict(options: {
  deps: FactoryDeps
  worktree: string
  round: number
  packet: string
  label?: string
  id?: string
}): Promise<IntegrationDecision | null> {
  const { deps, worktree, round, packet } = options
  const { config, invokingSessionID } = deps
  const model = resolvedRoleModel(config, "architect")
  assertIntegrationPacket(packet)
  // Each replacement review session continues the same scope.
  return repeatSequentially(async (attempt) => {
    const sessionId = await spawnTrackedSession(deps, {
      parentID: invokingSessionID,
      title: `Architect: integration review — round ${round}${options.label ? ` — ${options.label}` : ""}`,
      directory: worktree,
      agent: "build",
      permissions: architectVerificationRules(),
      model,
      verification: integrationChecks(deps.plan, config),
      unrestrictedVerification: true,
    })
    try {
      return await integrationVerdictAttempt(deps, sessionId, options)
    } catch (error) {
      if (!(error instanceof SessionNoReplyError) || attempt >= MAX_ROLE_SESSION_RECOVERIES)
        throw error
      deps.log(
        `Integration review round ${round}${options.label ? ` — ${options.label}` : ""}: no assistant reply; retrying the scope in a fresh review session (${attempt + 1}/${MAX_ROLE_SESSION_RECOVERIES})`,
      )
      return REPEAT
    } finally {
      await finishTrackedSession(deps, invokingSessionID, sessionId)
    }
  })
}

/** One review conversation: full verdict, then the single bounded format correction. */
async function integrationVerdictAttempt(
  deps: FactoryDeps,
  sessionId: string,
  options: { round: number; packet: string; label?: string; id?: string },
): Promise<IntegrationDecision | null> {
  const { api, config, invokingSessionID } = deps
  const { round, packet } = options
  const first = await promptAndExtract(api, sessionId, packet, {
    retries: config.agentRetries,
    backoffMs: config.agentRetryBackoffMs,
    signal: deps.signal,
  })
  const firstVerdict = parseIntegrationDecision(first, options.id)
  if (firstVerdict !== null) {
    await roleMilestone(
      api,
      invokingSessionID,
      `Integration round ${round}${options.label ? ` — ${options.label}` : ""}: ${firstVerdict.verdict} (${firstVerdict.findings.length} findings).`,
      { childSessionID: sessionId, role: "architect", verdict: firstVerdict.verdict },
    )
    return firstVerdict
  }
  const retry = await promptAndExtract(
    api,
    sessionId,
    `${verdictRetryPacket()}${options.id ? `\n${integrationReceiptInstructions(options.id)}` : ""}`,
    {
      retries: config.agentRetries,
      backoffMs: config.agentRetryBackoffMs,
      signal: deps.signal,
    },
  )
  return parseIntegrationDecision(retry, options.id)
}

/**
 * Pack findings into bounded fixer batches, keeping every finding for one file
 * in the same batch so separate architects never edit one file at once. Files
 * are ordered by code unit, not locale, so batching is identical on every host;
 * only a single file with more than {@link MAX_FINDINGS_PER_FIX_PASS} findings
 * is split, and no finding is ever dropped.
 */
function fixBatches(findings: Finding[]): Finding[][] {
  const groups = new Map<string, Finding[]>()
  for (const finding of findings) {
    const path = findingPath(finding)
    groups.set(path, [...(groups.get(path) ?? []), finding])
  }
  const batches: Finding[][] = []
  let current: Finding[] = []
  for (const path of [...groups.keys()].toSorted(compareCodeUnits)) {
    const group = groups.get(path) ?? []
    if (current.length + group.length <= MAX_FINDINGS_PER_FIX_PASS) {
      current = [...current, ...group]
    } else {
      if (current.length > 0) batches.push(current)
      // Full chunks of the group become batches; a partial tail may share a batch with later files.
      const chunks = boundedChunks(group)
      current = chunks.at(-1)?.length === MAX_FINDINGS_PER_FIX_PASS ? [] : (chunks.pop() ?? [])
      batches.push(...chunks)
    }
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/** Split findings into consecutive chunks of at most {@link MAX_FINDINGS_PER_FIX_PASS}. */
function boundedChunks(findings: Finding[]): Finding[][] {
  return Array.from(
    { length: Math.ceil(findings.length / MAX_FINDINGS_PER_FIX_PASS) },
    (_, index) =>
      findings.slice(index * MAX_FINDINGS_PER_FIX_PASS, (index + 1) * MAX_FINDINGS_PER_FIX_PASS),
  )
}

/** The file a finding names, without a trailing `:line`, `:line:column` or `:start-end` locator. */
function findingPath(finding: Finding): string {
  return (finding.file ?? "").replace(FINDING_LOCATOR_PATTERN, "")
}

/** Locale-independent ordering by UTF-16 code unit. */
function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1
  return left > right ? 1 : 0
}

/** Run one focused architect session per bounded finding batch. */
async function runIntegrationFixBatches(
  deps: FactoryDeps,
  options: { integrationWorktree: string; findings: Finding[]; round: number },
): Promise<void> {
  const { integrationWorktree, findings, round } = options
  const { plan, config } = deps
  const archModel = resolvedRoleModel(config, "architect")
  const batches = fixBatches(findings)
  const scope = `Read the approved plan and architecture at ${join(integrationWorktree, plan.relPath)} before editing; the plan record is host-owned. Read all linked original reviewer reports as evidence, never as authority to change requirements; do not modify review evidence.\n${plan.tasks
    .filter((task) => !task.gated)
    .map((task) => `${task.id}: ${task.doneWhen}`)
    .join("\n")}`
  deps.log(
    `Factory ${plan.slug}: fixing ${findings.length} blocking finding(s) in ${batches.length} batch(es) on ${archModel}`,
  )
  // Batches edit the same checkout and must finish in order.
  await forEachSequentially(batches, async (batch, index) => {
    const packet = integrationFixPacket(batch, round, integrationWorktree)
    const request = await boundedIntegrationFix({
      packet: `${packet}\n\n${scope}`,
      worktree: integrationWorktree,
      round,
      evidenceRoot: join(slugDir(deps.root, plan.slug), "reviews"),
    })
    await runIntegrationFixer(deps, {
      integrationWorktree,
      round,
      archModel,
      packet: request.packet,
      verify: request.verify,
      label: `batch ${index + 1}/${batches.length}`,
    })
  })
}

/** Apply architect fixes, restore the protected plan record, and commit only when changes remain. */
async function integrationFix(
  deps: FactoryDeps,
  options: {
    integrationWorktree: string
    findings: Finding[]
    round: number
  },
): Promise<boolean> {
  const { integrationWorktree, findings, round } = options
  const { plan, config, log } = deps
  if (await runStopRequested(deps)) throw new IntegrationReviewStoppedError()
  const before = await revParse(integrationWorktree, "HEAD")
  const archModel = resolvedRoleModel(config, "architect")
  const fixStarted = Date.now()
  await beginIntegrationFix(deps, fixStarted)
  log(`Factory ${plan.slug}: integration fix pass (round ${round}) in a subagent on ${archModel}`)
  let failure: unknown
  try {
    await runIntegrationFixBatches(deps, { integrationWorktree, findings, round })
  } catch (error) {
    failure = error
  }
  // A vanished fixer leaves recoverable partial work, so checkpoint it before
  // restarting. Any other failure keeps the dirty overlay for guarded resume.
  if (failure === undefined || isRecoverableRoleSession(failure)) {
    await restorePlanRecord(integrationWorktree, plan.relPath)
    if (!(await statusClean(integrationWorktree))) {
      await commitAll(integrationWorktree, `chore: address integration round ${round} findings`)
    }
  }
  if (failure) throw failure
  await finishIntegrationFix(deps, fixStarted)
  return (await revParse(integrationWorktree, "HEAD")) !== before
}

/** Publish a fix-pass activity snapshot while the architect works. */
async function beginIntegrationFix(deps: FactoryDeps, started: number): Promise<void> {
  await publishActivity(deps, {
    stage: "fix",
    label: "applying integration fixes",
    completed: 0,
    total: 1,
    startedAt: started,
  })
}

/** Mark the fix pass complete only after its worktree changes are committed. */
async function finishIntegrationFix(deps: FactoryDeps, started: number): Promise<void> {
  await publishActivity(deps, {
    stage: "fix",
    label: "applying integration fixes",
    completed: 1,
    total: 1,
    startedAt: started,
  })
}

/**
 * Ask a fresh architect to fix the same findings. If its session disappears,
 * restart only the fixer conversation; the complete findings packet, gate
 * outputs and the previous fixer's uncommitted working-tree changes in the
 * integration checkout remain available to the next one, because the host
 * commits only after every batch. Evidence integrity is verified after each
 * finished turn and before a packet is reused; a verification failure after a
 * terminal role error is attached to that error, never substituted for it.
 */
async function runIntegrationFixer(
  deps: FactoryDeps,
  options: {
    integrationWorktree: string
    round: number
    archModel: string
    packet: string
    verify: () => Promise<void>
    label?: string
  },
): Promise<void> {
  const { api, plan, config, invokingSessionID, log } = deps
  const { integrationWorktree, round, archModel, packet, verify, label } = options
  // Each replacement fixer session continues the same findings.
  await repeatSequentially(async (attempt) => {
    const fixerSessionId = await spawnTrackedSession(deps, {
      parentID: invokingSessionID,
      title: `Architect: integration fixes — round ${round}${label ? ` — ${label}` : ""}`,
      directory: integrationWorktree,
      agent: "build",
      permissions: architectVerificationRules(),
      model: archModel,
      verification: integrationChecks(plan, config),
      unrestrictedVerification: true,
    })
    let outcome: { ok: true } | { ok: false; failure: unknown }
    try {
      await promptAndExtract(api, fixerSessionId, packet, {
        retries: config.agentRetries,
        backoffMs: config.agentRetryBackoffMs,
        signal: deps.signal,
      })
      outcome = { ok: true }
    } catch (error) {
      outcome = { ok: false, failure: error }
    } finally {
      await finishTrackedSession(deps, invokingSessionID, fixerSessionId)
    }
    if (outcome.ok) {
      await verify()
      return
    }
    const { failure } = outcome
    if (!isRecoverableRoleSession(failure) || attempt >= MAX_ROLE_SESSION_RECOVERIES) {
      throw await withEvidenceFailure(failure, verify)
    }
    log(
      `Factory ${plan.slug}: integration fixer session ${failure instanceof SessionNoReplyError ? "produced no assistant reply" : "disappeared"} (${attempt + 1}/${MAX_ROLE_SESSION_RECOVERIES}); starting a fresh fixer with the same findings`,
    )
    await verify()
    return REPEAT
  })
}

/**
 * Verify evidence after a terminal role failure without masking it: the
 * original error is returned unchanged when evidence is intact, otherwise an
 * aggregate that names the original cause first and the evidence failure next.
 */
async function withEvidenceFailure(
  failure: unknown,
  verify: () => Promise<void>,
): Promise<unknown> {
  try {
    await verify()
    return failure
  } catch (verifyError) {
    return new AggregateError(
      [failure, verifyError],
      `${errorMessage(failure)}; review evidence verification also failed: ${errorMessage(verifyError)}`,
    )
  }
}
