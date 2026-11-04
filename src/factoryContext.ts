import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { saveCheckpoint, slugDir } from "./checkpoint.ts"
import { isStopRequestReason, stopRequested, stopRequestReasonSync } from "./checkpointStop.ts"
import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import { codePointPrefix } from "./excerpt.ts"
import { INVOKING_SESSION_ID_KEY, PARENT_ID_KEY } from "./externalKeys.ts"
import type { ReadinessModelLookup } from "./feasibility.ts"
import { currentBranch, isAncestor, revParse, shortOid } from "./git.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { MAKINA_PERMISSIONS } from "./permissions.ts"
import { withFrontmatter } from "./plan.ts"
import { integrationChecks } from "./planChecks.ts"
import { taskPacketRelPath } from "./planPaths.ts"
import { clearFactoryActivity, type FactoryActivity, writeFactoryActivity } from "./progress.ts"
import type { InstructionFiles } from "./prompts.ts"
import { repairRunPlanRecord } from "./repair.ts"
import { CHECKOUT_ONLY_RULE } from "./roleCheckoutOnly.ts"
import { parentAbortCause } from "./runControl.ts"
import { createKeyedSerializer, REPEAT, repeatSequentially } from "./sequential.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
import { SessionLostError } from "./sessionLostError.ts"
import { SessionNoReplyError } from "./sessionNoReplyError.ts"
import {
  finishRoleSession,
  type PromptOptions,
  promptAndExtract,
  type SessionApi,
  type SpawnOptions,
  spawnSession,
} from "./sessions.ts"
import { SessionTransportError } from "./sessionTransportError.ts"
import { SessionTurnError } from "./sessionTurnError.ts"
import type { TaskOrchestrator } from "./taskOrchestrator.ts"
import type { TokenTotals } from "./tokenUsage.ts"
import {
  type Checkpoint,
  type FactoryConfig,
  type FactoryModels,
  type Finding,
  type IntegrationProgress,
  NON_BLOCKING_SEVERITY,
  type PermissionRule,
  type Plan,
  type Task,
  type TaskCheckpoint,
  type TaskStatus,
  type ToolCalling,
} from "./types.ts"
import { architectVerificationRules } from "./verification.ts"

/**
 * Task-level budget of fresh-session restarts for lost or silent role sessions
 * and coordinators: it accumulates across stages and survives checkpoint
 * resumes (persisted as `transientRetries`), and only an explicit retry of a
 * failed task resets it. A lost host session is not a code failure.
 * `factoryIntegration.ts` reuses the same value for the run-level integration
 * `sessionRecoveries` budget, which is persisted in the checkpoint's
 * integration progress but bounds only consecutive session losses within one
 * invocation: a successful round resets it, and so does each fresh invocation
 * (`initializeCheckpoint` in `factory.ts`).
 */
const MAX_ROLE_SESSION_RECOVERIES = 3

/**
 * Per-call bound on fresh-session replacements inside one sequential scope: an
 * integration fixer batch, a plan-amendment architect or an integration review
 * scope. The counter is local to that call, resets on every call and resume and
 * is never checkpointed; it sits inside the integration `sessionRecoveries`
 * budget ({@link MAX_ROLE_SESSION_RECOVERIES}), which bounds how many
 * consecutive times a lost session may restart the whole integration step
 * within one invocation. Fixer
 * and amendment scopes restart locally on a lost or silent session; a review
 * scope restarts locally only on no reply, and a lost review session falls
 * through to that round-level recovery.
 */
const MAX_SCOPE_SESSION_RESTARTS = 3

/**
 * Prompt retry policy for a role turn: the configured transient retries and
 * backoff, cancelled by exactly the given signal. Callers pass their own signal
 * source (task, run or scope signal) explicitly so stop semantics never change
 * implicitly; an absent signal stays absent.
 */
function roleTurnOptions(
  deps: Pick<FactoryDeps, "config" | "recordTokens">,
  signal: AbortSignal | undefined,
): PromptOptions {
  let choice: Partial<{ onUsage: (tokens: TokenTotals) => void }>
  if (deps.recordTokens) {
    choice = { onUsage: deps.recordTokens }
  } else {
    choice = {}
  }
  return {
    retries: deps.config.agentRetries,
    backoffMs: deps.config.agentRetryBackoffMs,
    signal,
    ...choice,
  }
}

/** A settled promise's value, or its rejection as data. */
type Settled<T> = { value: T } | { error: unknown }

/**
 * Capture a promise's rejection as data, so a rejected `undefined` still reads
 * as a failure and the caller decides cleanup ordering and error precedence.
 */
async function settled<T>(work: Promise<T>): Promise<Settled<T>> {
  try {
    return { value: await work }
  } catch (error) {
    return { error }
  }
}

/**
 * Prior findings are verification context, not a second full evidence
 * transcript: a compacted note holds at most this many UTF-16 code units,
 * including its truncation marker.
 */
const PRIOR_FINDING_NOTE_LIMIT = 1000

/** Appended to a prior-finding note that was cut to {@link PRIOR_FINDING_NOTE_LIMIT}. */
const PRIOR_FINDING_TRUNCATION_MARKER = "…"

/** Host states that require a fresh role conversation rather than another turn on the dead one. */
function isRecoverableRoleSession(error: unknown): boolean {
  return (
    error instanceof SessionLostError ||
    error instanceof SessionNoReplyError ||
    error instanceof SessionTransportError
  )
}

/**
 * How a recoverable role session was lost, worded for logs and chat milestones:
 * a session that answered without assistant text is distinguished from one the
 * host no longer has.
 */
function roleSessionLossLabel(error: unknown): string {
  if (error instanceof SessionTransportError) {
    return "lost its provider connection"
  }
  if (error instanceof SessionNoReplyError) {
    return "produced no assistant reply"
  }
  return "disappeared"
}

/**
 * Developer and reviewer tool rules: raw shell is denied entirely, so git
 * history stays host-owned and configured lightweight checks reach the host
 * only through `makina_verify`; role subagents never spawn further subagents
 * or start nested implementation runs.
 */
const ROLE_TOOL_RULES: readonly PermissionRule[] = [
  { action: "shell", resource: "*", effect: "deny" },
  { action: MAKINA_PERMISSIONS.verify, resource: "*", effect: "allow" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: MAKINA_PERMISSIONS.implement, resource: "*", effect: "deny" },
  { action: MAKINA_PERMISSIONS.task, resource: "*", effect: "deny" },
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
function planRecordRules(plan: Plan): PermissionRule[] {
  return [
    { action: "edit", resource: `${plan.relPath}/**`, effect: "deny" },
    { action: "edit", resource: `**/${plan.relPath}/**`, effect: "deny" },
  ]
}

/**
 * Developers build, but never edit the plan record and never write git history.
 * A developer of a known task edits only that task's exact touches: a junior task
 * is bounded to the files it names, so any other edit is refused by the host.
 * Nothing outside its own checkout is read, searched or written (CHECKOUT_ONLY_RULE).
 */
function developerRules(plan: Plan, task?: Task): PermissionRule[] {
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...["read", "grep", "glob", "execute"].map(
      (action): PermissionRule => ({ action, resource: "*", effect: "allow" }),
    ),
    ...taskEditRules(task),
    ...ROLE_TOOL_RULES,
    ...planRecordRules(plan),
    CHECKOUT_ONLY_RULE,
  ]
}

/** Edits allowed everywhere without a task; with one, denied everywhere except its exact touches. */
function taskEditRules(task: Task | undefined): PermissionRule[] {
  if (task === undefined) {
    return [{ action: "edit", resource: "*", effect: "allow" }]
  }
  return [
    { action: "edit", resource: "*", effect: "deny" },
    ...task.touches.map(
      (touch): PermissionRule => ({ action: "edit", resource: touch, effect: "allow" }),
    ),
  ]
}

/** Reviewers judge but never build: all edits denied, on top of the developer denials. */
function reviewerRules(plan: Plan): PermissionRule[] {
  return [...developerRules(plan), { action: "edit", resource: "*", effect: "deny" }]
}

/**
 * Lifecycle tools an implementing factory architect (task takeover, integration
 * fixer, plan amender) must never call: a nested implementation, repair or
 * planning run would mutate host-owned Git and run state from inside a role.
 */
const IMPLEMENTING_ARCHITECT_DENIED_ACTIONS: readonly string[] = [
  MAKINA_PERMISSIONS.implement,
  MAKINA_PERMISSIONS.repair,
  MAKINA_PERMISSIONS.repairFeedback,
  MAKINA_PERMISSIONS.plan,
]

/**
 * Implementing architects keep the unrestricted verification and edit
 * authority their work needs, while nested lifecycle runs are denied after the
 * allow rule. Repair architects reuse these rules (see `repairPermissions` in
 * repairDriver.ts) with only the makina_repair denial dropped, for the locked
 * recovery path the repair packet requires. Like every factory role, they reach
 * nothing outside their own checkout (CHECKOUT_ONLY_RULE).
 */
function implementingArchitectRules(): PermissionRule[] {
  return [
    ...architectVerificationRules(),
    ...IMPLEMENTING_ARCHITECT_DENIED_ACTIONS.map(
      (action): PermissionRule => ({ action, resource: "*", effect: "deny" }),
    ),
    CHECKOUT_ONLY_RULE,
  ]
}

/** Name a checkout's branch, or its detached HEAD (an empty branch name), for a refusal. */
function branchLabel(branch: string): string {
  if (branch) {
    return `branch ${branch}`
  }
  return "a detached HEAD"
}

/**
 * Require a host-owned checkout to still be on its owned branch and, given
 * `since`, its HEAD to still descend from that commit, before the host takes
 * HEAD as that branch's work (a commit, a review pin or a landing). Roles with
 * shell authority could otherwise switch branches, detach HEAD or rewrite the
 * branch, so the host would commit, review or land a tree that is not the
 * branch's reviewed history.
 * @returns The verified HEAD commit.
 * @throws {Error} Naming the actual branch or detached HEAD, or the rewritten
 *   history, and the refused `action`; nothing is committed or restored.
 */
async function assertOwnedBranchCheckout(options: {
  worktree: string
  branch: string
  /** What the checkout is, for example "integration checkout". */
  subject: string
  /** What the host refuses to do, for example "commit integration fixes". */
  action: string
  since?: string
}): Promise<string> {
  const { worktree, branch, subject, action, since } = options
  const actual = await currentBranch(worktree)
  if (actual !== branch) {
    throw new Error(
      `refused: ${subject} ${worktree} is on ${branchLabel(actual)}, not its owned branch ${branch}; refusing to ${action}; stopped-run recovery is required before the run can continue`,
    )
  }
  const head = await revParse(worktree, "HEAD")
  if (since !== undefined && !(await isAncestor(worktree, since, head))) {
    throw new Error(
      `refused: ${subject} ${worktree} rewrote ${branch}: HEAD ${shortOid(head)} no longer descends from ${shortOid(since)}; refusing to ${action}; stopped-run recovery is required before the run can continue`,
    )
  }
  return head
}

/**
 * One review conversation's verdict with its single bounded format correction:
 * prompt `packet` and parse the reply; when it does not parse, prompt
 * `retryPacket` once in the same session and parse that reply. A parsed
 * verdict, from either reply, is passed through `announce`.
 * @returns The announced verdict, or null when neither reply parses.
 * @throws Any prompt failure unchanged, including {@link SessionNoReplyError}
 *   and {@link SessionLostError}, so the caller keeps its session recovery.
 */
async function promptVerdictWithFormatRetry<T>(
  api: SessionApi,
  sessionId: string,
  turn: {
    packet: string
    retryPacket: string
    options: PromptOptions
    parse: (text: string) => T | null
    announce: (verdict: T) => Promise<T>
  },
): Promise<T | null> {
  const { packet, retryPacket, options, parse, announce } = turn
  const first = parse(await promptAndExtract(api, sessionId, packet, options))
  if (first !== null) {
    return announce(first)
  }
  const retried = parse(await promptAndExtract(api, sessionId, retryPacket, options))
  if (retried === null) {
    return null
  }
  return announce(retried)
}

/** Host capabilities and validated inputs for a run rooted on the configured base branch. */
interface FactoryDeps {
  api: SessionApi
  root: string
  plan: Plan
  config: FactoryConfig
  [INVOKING_SESSION_ID_KEY]: string
  /** How the host's model calls the core tools, which shapes the resume advice a stopped run reports. */
  toolCalling: ToolCalling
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
  /** Tally the tokens role turns spend: the run's integration roles, or the task a task-scoped copy belongs to. */
  recordTokens?: (tokens: TokenTotals) => void
  /**
   * Reports whether a model reference is available to this host instance in
   * the given directory. When provided, every configured role model is checked
   * against it at run start so a wrong id refuses the run instead of letting
   * the host silently substitute an arbitrary model from the catalog.
   */
  modelExists?: ReadinessModelLookup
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
  statuses: Map<string, TaskStatus>
  runnable: Task[]
  skipped: string[]
  failed: string[]
  queue: Task[]
  active: number
  wakeups: Array<() => void>
}

/** Serialize host-owned plan-branch mutations behind one per-run landing chain. */
type LandingSerializer = <T>(fn: () => Promise<T>) => Promise<T>

/**
 * The run's current approved plan, shared by every task worker: a task's plan
 * amendment replaces it, so tasks claimed later and the integration judge the
 * amended contract.
 */
interface PlanContract {
  plan: Plan
}

/** Shared worker-pool state each task worker claims from. */
interface TaskPoolContext {
  pool: TaskPoolState
  checkpoint: Checkpoint
  serialized: LandingSerializer
  contract: PlanContract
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
  statuses: Map<string, TaskStatus>
  contract: PlanContract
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
  statuses: Map<string, TaskStatus>
  serialized: LandingSerializer
  contract: PlanContract
  tstate: TaskCheckpoint
  worktree: string
  taskBranch: string
  developerSessionId?: string
  developed: boolean
  instructions: InstructionFiles
  gatesOutput?: string
}

/** Merge frontmatter fields into a task packet in `workdir`; the caller commits the change. */
async function writeTaskStatus(
  workdir: string,
  plan: Plan,
  task: Task,
  updates: Record<string, string>,
): Promise<void> {
  const path = join(workdir, plan.relPath, taskPacketRelPath(task.file))
  const text = await readFile(path, "utf8")
  await writeFile(path, withFrontmatter(text, updates))
}

/** The session API and stop-monitor registration that tracked role sessions need. */
type TrackedSessionDeps = Pick<FactoryDeps, "api" | "trackSession" | "untrackSession">

/**
 * Spawn a role session and register it for immediate host interruption on stop. A run's role keeps
 * its current plan's declared toolchains in its shell unless the spawn names its own.
 */
async function spawnTrackedSession(
  deps: TrackedSessionDeps & { plan?: Pick<Plan, "toolchains"> },
  options: SpawnOptions,
): Promise<string> {
  const toolchains = options.toolchains ?? deps.plan?.toolchains
  const id = await spawnSession(deps.api, { ...options, toolchains })
  deps.trackSession?.(id)
  return id
}

/**
 * Finish a role session after its host turn is cancelled, unregistering it only
 * once the finish is confirmed; an unconfirmed finish stays tracked so a later
 * stop still interrupts a session that may be running.
 */
async function finishTrackedSession(
  deps: TrackedSessionDeps,
  parentId: string,
  sessionId: string,
): Promise<void> {
  await finishRoleSession(deps.api, parentId, sessionId)
  deps.untrackSession?.(sessionId)
}

/**
 * Finish and unregister a role session after its turn has already settled,
 * without letting a cleanup failure hide the turn's own cause. A successful
 * finish leaves `outcome` for the caller to judge; a failed finish after a
 * successful turn rethrows the cleanup error unchanged; when both failed, an
 * `AggregateError` names the turn failure first and the cleanup failure second.
 * The aggregate deliberately carries no `cause`, so an unconfirmed finish is
 * never classified as a recoverable session loss through its turn error.
 */
async function finishAfterTurn(
  deps: TrackedSessionDeps,
  parentId: string,
  sessionId: string,
  outcome: Settled<unknown>,
): Promise<void> {
  const cleanup = await settled(finishTrackedSession(deps, parentId, sessionId))
  if (!("error" in cleanup)) {
    return
  }
  if (!("error" in outcome)) {
    throw cleanup.error
  }
  throw new AggregateError(
    [outcome.error, cleanup.error],
    `${errorMessage(outcome.error)}\nRole cleanup also failed: ${errorMessage(cleanup.error)}`,
  )
}

/**
 * One integration-architect scope (a review scope, a fixer batch or a plan
 * amendment) and what each caller owns: the cancelling `signal`, the session
 * `title`, checkout `directory`, `permissions` and pinned `model`, the `turn`
 * prompted in each fresh session, the `onSuccess` judgment of a finished turn,
 * which failures are `restartable`, the `restartLog` line, an optional
 * `onTerminal` mapping of the error that ends the scope, and an optional
 * `beforeRestart` step run before a replacement session is spawned.
 */
interface ArchitectScope<T, R> {
  signal: AbortSignal | undefined
  title: string
  directory: string
  /** Trees outside `directory` the architect reads, never writes (see SpawnOptions). */
  readable?: readonly string[]
  permissions: SpawnOptions["permissions"]
  model: string
  turn: (sessionId: string) => Promise<T>
  onSuccess: (value: T) => Promise<R>
  restartable: (error: unknown) => boolean
  restartLog: (error: unknown, attempt: number) => string
  onTerminal?: (error: unknown) => Promise<unknown>
  beforeRestart?: () => Promise<void>
}

/**
 * Run one integration-architect scope in fresh build sessions with the plan's
 * integration checks and unrestricted verification, restarting it locally at
 * most {@link MAX_SCOPE_SESSION_RESTARTS} times. Ordering is the safety
 * contract: a stop (aborted signal or persisted kill-switch marker) observed
 * before a (replacement) session exists never spawns one, and every session is
 * finished and unregistered before its outcome is judged, so a shell-capable
 * architect can no longer mutate the checkout while `onSuccess` inspects it; an
 * unconfirmed finish fails the scope, still naming the turn's own failure.
 */
function runArchitectScope<T, R>(deps: FactoryDeps, scope: ArchitectScope<T, R>): Promise<R> {
  const { invokingSessionID } = deps
  return repeatSequentially(async (attempt) => {
    scope.signal?.throwIfAborted()
    if (await runStopRequested(deps)) {
      throw new IntegrationReviewStoppedError()
    }
    const sessionId = await spawnTrackedSession(deps, {
      [PARENT_ID_KEY]: invokingSessionID,
      title: scope.title,
      directory: scope.directory,
      readable: scope.readable,
      permissions: scope.permissions,
      model: scope.model,
      verification: integrationChecks(deps.plan, deps.config),
      unrestrictedVerification: true,
    })
    const outcome = await settled(scope.turn(sessionId))
    await finishAfterTurn(deps, invokingSessionID, sessionId, outcome)
    if (!("error" in outcome)) {
      return scope.onSuccess(outcome.value)
    }
    const { error } = outcome
    if (!scope.restartable(error) || attempt >= MAX_SCOPE_SESSION_RESTARTS) {
      let choice2: unknown
      if (scope.onTerminal) {
        choice2 = await scope.onTerminal(error)
      } else {
        choice2 = error
      }
      throw choice2
    }
    deps.log(scope.restartLog(error, attempt))
    await scope.beforeRestart?.()
    return REPEAT
  })
}

/** The caller-supplied fields of one activity snapshot; the clock fields are stamped on build. */
type ActivityInput = Omit<FactoryActivity, "updatedAt" | "lastProgressAt">

/** Build one activity snapshot with a consistent clock. */
function factoryActivity(input: ActivityInput): FactoryActivity {
  const now = Date.now()
  return { ...input, updatedAt: now, lastProgressAt: now }
}

/** The run fields that name one plan's activity snapshot. */
type ActivityOwner = Pick<FactoryDeps, "root" | "plan">

/** Each plan's activity update queue; an idle queue removes itself. */
const activityQueues = createKeyedSerializer()

/**
 * Apply one plan's activity updates strictly in issue order. Each write is
 * atomic on its own but renames in completion order, so an unordered earlier
 * snapshot could replace a later one; detached reporter snapshots, awaited
 * publications and the run's clear therefore share one queue. A failed update
 * rejects only its own caller and never blocks the next one.
 */
function queueActivityUpdate(owner: ActivityOwner, update: () => Promise<void>): Promise<void> {
  return activityQueues.run(slugDir(owner.root, owner.plan.slug), update)
}

/** Told each activity snapshot a run publishes, or undefined once it clears its activity. */
type RunActivityListener = (activity: FactoryActivity | undefined) => void

/** Process-wide observers of each plan's run activity, keyed by the plan's state directory. */
function activityListeners(): Map<string, Set<RunActivityListener>> {
  return reloadSafeRegistry<{ listeners: Map<string, Set<RunActivityListener>> }>(
    "run-activity-listeners",
    () => ({ listeners: new Map() }),
  ).listeners
}

/** Tell every observer of `owner`'s plan, in issue order, without letting one observer fail the run. */
function announceActivity(owner: ActivityOwner, activity: FactoryActivity | undefined): void {
  for (const listener of activityListeners().get(slugDir(owner.root, owner.plan.slug)) ?? []) {
    try {
      listener(activity)
    } catch (error) {
      // An observer only renders progress; its failure never reaches the run it observes.
      appendDiagnostic(`run activity observer failed: ${errorMessage(error)}`)
    }
  }
}

/**
 * Observe the activity of plan `slug` in `root` as each snapshot is written,
 * in issue order; the returned function stops observing.
 */
function observeRunActivity(root: string, slug: string, listener: RunActivityListener): () => void {
  const key = slugDir(root, slug)
  const listeners = activityListeners()
  const observers = listeners.get(key) ?? new Set<RunActivityListener>()
  listeners.set(key, observers)
  observers.add(listener)
  return () => {
    observers.delete(listener)
    if (observers.size === 0 && listeners.get(key) === observers) {
      listeners.delete(key)
    }
  }
}

/** Replace this plan's activity snapshot, in issue order with every other activity update. */
function writeRunActivity(owner: ActivityOwner, activity: FactoryActivity): Promise<void> {
  return queueActivityUpdate(owner, async () => {
    await writeFactoryActivity(owner.root, owner.plan.slug, activity)
    announceActivity(owner, activity)
  })
}

/** Remove this plan's activity snapshot after every activity update issued before it. */
function clearRunActivity(owner: ActivityOwner): Promise<void> {
  return queueActivityUpdate(owner, async () => {
    await clearFactoryActivity(owner.root, owner.plan.slug)
    announceActivity(owner, undefined)
  })
}

/**
 * Publish a progress-only activity snapshot without letting a failed dashboard
 * write fail the host work it reports: the failure is logged with `what` and
 * swallowed. The write stays awaited so this plan's activity queue keeps its
 * issue order.
 */
async function publishProgress(
  deps: FactoryDeps,
  input: ActivityInput,
  what = "activity",
): Promise<void> {
  try {
    await writeRunActivity(deps, factoryActivity(input))
  } catch (error) {
    deps.log(`${what} update failed: ${errorMessage(error)}`)
  }
}

/** Minor observations are recorded follow-ups; blockers and majors must be fixed. */
function blockingFindings(findings: Finding[]): Finding[] {
  return findings.filter((finding) => finding.severity !== NON_BLOCKING_SEVERITY)
}

/**
 * Bound prior-finding prose before carrying it into the next delta packet: an
 * over-long note keeps whole code points only and, with its marker, fits
 * {@link PRIOR_FINDING_NOTE_LIMIT}, so no lone surrogate reaches the
 * checkpoint, the accepted follow-ups or the next review packet.
 */
function compactFindings(findings: Finding[]): Finding[] {
  return findings.map((finding) => {
    if (finding.note && finding.note.length > PRIOR_FINDING_NOTE_LIMIT) {
      return { ...finding, note: compactNote(finding.note) }
    }
    return finding
  })
}

/** Cut an over-long note on a code point boundary and mark the cut. */
function compactNote(note: string): string {
  const kept = codePointPrefix(
    note,
    PRIOR_FINDING_NOTE_LIMIT - PRIOR_FINDING_TRUNCATION_MARKER.length,
  )
  return `${kept}${PRIOR_FINDING_TRUNCATION_MARKER}`
}

/** A run stops once its signal aborts or the plan's kill-switch marker is persisted. */
function runStopRequested(deps: FactoryDeps): Promise<boolean> {
  if (deps.signal?.aborted) {
    return Promise.resolve(true)
  }
  return stopRequested(deps.root, deps.plan.slug)
}

/** Prefix of a stop cause recorded for an abort reason that is not a stop request. */
const INTERRUPTED_CAUSE_PREFIX = "interrupted: "

/**
 * The exact stop cause recorded for a host abort whose reason is not a stop
 * request; the single source for matching such a cause later.
 */
function interruptedCause(reason: string): string {
  return `${INTERRUPTED_CAUSE_PREFIX}${reason}`
}

/** Name the actual stop source so a report never says only that the run stopped. */
function stopCause(deps: FactoryDeps): string {
  if (deps.signal?.aborted) {
    const message = parentAbortCause(deps.signal.reason)
    if (isStopRequestReason(message)) {
      return message
    }
    return interruptedCause(message)
  }
  // The marker was seen before the stop monitor's next poll aborted the signal.
  return (
    stopRequestReasonSync(deps.root, deps.plan.slug) ??
    "stop requested by the kill switch, whose request was removed before its source was read"
  )
}

/**
 * Persist a stopped run: name its actual cause (with an optional suffix such as
 * a concurrent failure), record it as the checkpoint's stop reason in the
 * stopped phase, and return that cause for the caller's report.
 */
async function persistStop(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  suffix = "",
): Promise<string> {
  const cause = `${stopCause(deps)}${suffix}`
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(deps.root, checkpoint)
  return cause
}

/**
 * Persist a failed run: record `cause` as the checkpoint's failure reason in the
 * failed phase, then save, and return that cause for the caller's report.
 */
async function persistFailure(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  cause: string,
): Promise<string> {
  checkpoint.phase = "failed"
  checkpoint.failureReason = cause
  await saveCheckpoint(deps.root, checkpoint)
  return cause
}

/**
 * The run's pinned model for one role. factory.ts resolves and pins every
 * role model before dispatch, so an absent model is a host invariant breach
 * that fails closed rather than letting the catalog default substitute one.
 * @throws {Error} When the role model was never resolved.
 */
function resolvedRoleModel(config: FactoryConfig, role: keyof FactoryModels): string {
  const model = config.models[role]
  if (!model) {
    throw new Error(
      `refused: the ${role} model was not resolved before dispatch; a role never falls back to a catalog default`,
    )
  }
  return model
}

/** Repair once at a verification boundary; changed documents invalidate earlier acceptance. */
async function repairFactoryPlanRecord(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  worktree: string,
): Promise<boolean> {
  try {
    const repair = await repairRunPlanRecord(worktree, deps.plan, checkpoint)
    if (repair.changes.length === 0) {
      return false
    }
    deps.log(
      `repaired plan record (${repair.changes.join("; ")})${(repair.commit && ` as ${shortOid(repair.commit)}`) || ""}; continuing with fresh verification.`,
    )
    return true
  } catch (error) {
    throw new Error(
      `failed: automatic plan-record repair failed: ${errorMessage(error)} — the plan branch ${checkpoint.planBranch} is preserved`,
      { cause: error },
    )
  }
}

/** One settled integration round, which the checkpointed review loop turns into progress or an outcome. */
type IntegrationRound =
  | { kind: "accept"; detail?: string; followUps?: Finding[] }
  /**
   * A requested stop. `started` is false only when the round stopped before
   * running any gate or review, so it must not consume the round budget;
   * `concurrent` names a real review failure that coincided with the stop.
   */
  | { kind: "stop"; started: boolean; concurrent?: string }
  | { kind: "blocked"; detail: string }
  | { kind: "retry"; detail: string }
  /**
   * A committed authorized amendment. `plan` is the amended contract,
   * reloaded from the integration checkout, that every later round, the
   * completion records and the landing must judge against.
   */
  | { kind: "amend"; detail: string; plan: Plan }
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
 * An accepted integration names its closing round, the minor findings it
 * accepted as follow-ups, which the host records durably at landing, the plan
 * contract it was accepted against (amended when an owner-authorized
 * amendment was committed during review) and the exact plan-branch commit the
 * accepting review pinned (`head`), which landing must build on unchanged; a
 * refusal names its cause.
 */
type IntegrationOutcome =
  | { ok: true; rounds: number; followUps: Finding[]; plan: Plan; head: string }
  /** `concurrent` names a real failure that coincided with a stop, for the persisted stop cause. */
  | { ok: false; detail: string; concurrent?: string }

/** The accepted branch of {@link IntegrationOutcome} that completion records and landing consume. */
type IntegrationAcceptance = Extract<IntegrationOutcome, { ok: true }>

/** One integration round's inputs, carrying the loop's initialized progress record. */
interface IntegrationRoundOptions {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  round: number
  failures: { previous?: string }
  progress: IntegrationProgress
}

/** A run stop observed during integration review or fix work; it names no concurrent failure. */
class IntegrationReviewStoppedError extends Error {
  constructor(message = "integration work stopped: a run stop was requested") {
    super(message)
    this.name = "IntegrationReviewStoppedError"
  }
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
  if (error === undefined || error === null) {
    return false
  }
  const known = memo.get(error)
  if (known !== undefined) {
    return known
  }
  memo.set(error, false)
  let fallout =
    (signal?.aborted === true && error === signal.reason) ||
    (error as { name?: unknown }).name === "AbortError" ||
    error instanceof SessionInterruptedError ||
    error instanceof IntegrationReviewStoppedError
  if (!fallout) {
    if (error instanceof AggregateError && error.errors.length > 0) {
      fallout = error.errors.every((member) => isStopFallout(member, signal, memo))
    } else {
      fallout =
        error instanceof Error &&
        !(error instanceof SessionTurnError) &&
        isStopFallout(error.cause, signal, memo)
    }
  }
  memo.set(error, fallout)
  return fallout
}

/** Separator the factory places between a stop cause and a concurrent-failure suffix. */
const STOP_CAUSE_SUFFIX_SEPARATOR = "; "

/**
 * Suffix naming a real failure that coincided with a stop, or nothing when the
 * error is the stop's own fallout ({@link isStopFallout}); a single real
 * failure inside a mixed aggregate is still reported.
 */
function concurrentFailure(error: unknown, signal: AbortSignal | undefined): string {
  if (isStopFallout(error, signal)) {
    return ""
  }
  return `${STOP_CAUSE_SUFFIX_SEPARATOR}concurrent failure: ${errorMessage(error)}`
}

export type {
  ActivityInput,
  FactoryDeps,
  FactoryExecutionState,
  IntegrationAcceptance,
  IntegrationOutcome,
  IntegrationRound,
  IntegrationRoundOptions,
  LandingSerializer,
  TaskLandingOptions,
  TaskOutcome,
  TaskPoolContext,
  TaskPoolState,
  TaskRunContext,
  TaskRunOptions,
  TrackedSessionDeps,
}
export {
  assertOwnedBranchCheckout,
  blockingFindings,
  branchLabel,
  clearRunActivity,
  compactFindings,
  concurrentFailure,
  developerRules,
  factoryActivity,
  finishAfterTurn,
  finishTrackedSession,
  IntegrationReviewStoppedError,
  implementingArchitectRules,
  interruptedCause,
  isRecoverableRoleSession,
  MAX_ROLE_SESSION_RECOVERIES,
  MAX_SCOPE_SESSION_RESTARTS,
  observeRunActivity,
  PRIOR_FINDING_NOTE_LIMIT,
  persistFailure,
  persistStop,
  promptVerdictWithFormatRetry,
  publishProgress,
  repairFactoryPlanRecord,
  resolvedRoleModel,
  reviewerRules,
  roleSessionLossLabel,
  roleTurnOptions,
  runArchitectScope,
  runStopRequested,
  STOP_CAUSE_SUFFIX_SEPARATOR,
  settled,
  spawnTrackedSession,
  stopCause,
  writeRunActivity,
  writeTaskStatus,
}
