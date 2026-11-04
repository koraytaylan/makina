import {
  type CheckoutState,
  checkoutState,
  restoreCheckout,
  sameCheckout,
} from "./checkoutSnapshot.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { CHILD_SESSION_ID_KEY, PARENT_ID_KEY } from "./externalKeys.ts"
import { branchLabel } from "./factoryContext.ts"
import { finishTrackedSession, settled, spawnTrackedSession } from "./factoryRoleSessions.ts"
import { shortOid } from "./git.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { isPlainRecord } from "./record.ts"
import { finishRoleSession } from "./roleFinish.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import {
  forwardActivityWarnings,
  roleMilestone,
  taskRoleApi,
  taskSessionTitle,
} from "./sessionActivity.ts"
import type { PromptOptions, SessionApi, SpawnOptions } from "./sessions.ts"
import type { Gate, TaskCheckpoint, ToolCalling } from "./types.ts"
import { readOnlyArchitectRules } from "./verification.ts"

/** Bound supplemental coordinator instructions independently of task duration. */
const TASK_INSTRUCTIONS_LIMIT = 4000

/**
 * How long the coordinator's model may keep its turn open after the task reached a verified
 * terminal outcome. The outcome is already authoritative, so the turn is only owed a final
 * report; past this bound the host interrupts it instead of waiting for a model that never ends.
 */
const TERMINAL_SUMMARY_GRACE_MS = 120_000

/**
 * How long a non-terminal coordinator may go without any `makina_task` action in flight
 * before its turn is interrupted and re-prompted. A model driving the task calls the tool
 * continuously; one that waits or polls on its own (for example a busy loop in a code tool
 * running inside the host) only burns host resources.
 */
const TASK_IDLE_LIMIT_MS = 600_000

/** Idle interruptions tolerated per coordinator before the task fails rather than re-prompt again. */
const MAX_IDLE_RESTARTS = 2

/** An active task conversation that drives its own scoped tools and owns its role children. */
interface TaskOrchestrator {
  api: SessionApi
  id: string
  parentId: string
  slug: string
  /** Numbered task filename stem; absent only in live bindings created before a plugin reload. */
  file?: string
  brief: string
  worktree: string
  spawn: SpawnOptions
  architectModel: string
  /** Configured gates available without worker scope restrictions during architect diagnostics. */
  architectGates?: Gate[]
  turns: PromptOptions
  /** Overrides {@link TERMINAL_SUMMARY_GRACE_MS}. */
  summaryGraceMs?: number
  /** Overrides {@link TASK_IDLE_LIMIT_MS}. */
  idleLimitMs?: number
  /** Repair coordinators reuse the scoped driver with a workflow-specific contract. */
  protocol?: string
  /** How the coordinator's host calls core tools, which names the task tool in its prompts. */
  toolCalling: ToolCalling
  /**
   * Register a role session this coordinator spawns with the run's stop
   * monitor, so a stop interrupts it through the host at once; absent only in
   * live bindings created before a plugin reload.
   */
  trackSession?: (sessionId: string) => void
  /** Release a session registered through {@link TaskOrchestrator.trackSession} once it is finished. */
  untrackSession?: (sessionId: string) => void
}

/** Host-verified state returned after one task-orchestrator tool call. */
interface TaskProgress {
  stage: Exclude<TaskCheckpoint["stage"], "registered">
  done: boolean
  evidence: string
  outcome?: { ok: boolean; detail: string }
}

/** The task's host-owned state machine; only its bound orchestrator may advance it. */
interface TaskDriver {
  initial: TaskProgress
  advance: (instructions: string, signal: AbortSignal) => Promise<TaskProgress>
  /** Optional repair takeover; ordinary implementation tasks retain their read-only consultation. */
  escalate?: (instructions: string, signal: AbortSignal) => Promise<TaskProgress>
}

interface ActiveTask {
  task: TaskOrchestrator
  driver: TaskDriver
  progress: TaskProgress
  busy: boolean
  consulted: boolean
  controller: AbortController
  /** Aborts the coordinator's model turn once its grace after a terminal outcome has expired. */
  turnExpiry: AbortController
  summaryTimer?: ReturnType<typeof setTimeout>
  /** Aborts the current coordinator turn when no action has been in flight for the idle limit. */
  idle?: {
    controller: AbortController
    /** The idle limit this turn was armed with, resolved once from the task's override or the default. */
    limitMs: number
    timer?: ReturnType<typeof setTimeout>
  }
  pending?: Promise<TaskProgress>
  /**
   * Set when a read-only consultation mutated the checkout beyond host
   * restoration; every later action is refused so the task fails closed.
   */
  poisoned?: string
}

// Root-location plugin instances and hot reloads must share the same live task bindings.
function activeTasks(): Map<string, ActiveTask> {
  return reloadSafeRegistry("active-task-orchestrators", () => new Map<string, ActiveTask>())
}

/**
 * Execute only the calling orchestrator's next step; there is no caller-supplied target or phase.
 * The action observes the tool call's own signal, the binding's lifetime and the coordinator's
 * run signal (`turns.signal`), so a run stop cancels in-flight prompts and gates even when the
 * host cannot interrupt the coordinator's tool call.
 */
async function executeTaskAction(
  sessionId: string,
  input: unknown,
  signal: AbortSignal,
): Promise<TaskProgress> {
  const entry = activeTasks().get(sessionId)
  if (!entry) {
    throw new Error("refused: this session is not an active task orchestrator")
  }
  if (entry.poisoned) {
    throw new Error(`refused: ${entry.poisoned}`)
  }
  const request = taskRequest(input)
  if (entry.busy) {
    throw new Error("refused: this task already has an action in flight")
  }
  if (entry.progress.done) {
    return entry.progress
  }
  const signals = [signal, entry.controller.signal, entry.task.turns.signal].filter(
    (candidate): candidate is AbortSignal => candidate !== undefined,
  )
  for (const candidate of signals) {
    candidate.throwIfAborted()
  }
  entry.busy = true
  disarmIdleWatch(entry)
  const pending = performTaskAction(entry, request, AbortSignal.any(signals))
  entry.pending = pending
  try {
    return await pending
  } finally {
    entry.busy = false
    if (entry.progress.done) {
      startSummaryGrace(entry)
    } else {
      armIdleWatch(entry)
    }
  }
}

function disarmIdleWatch(entry: ActiveTask): void {
  if (entry.idle) {
    clearTimeout(entry.idle.timer)
  }
}

/** (Re)start the idle clock of the current coordinator turn; it runs only while no action is in flight. */
function armIdleWatch(entry: ActiveTask): void {
  const { idle } = entry
  if (!idle || idle.controller.signal.aborted) {
    return
  }
  clearTimeout(idle.timer)
  idle.timer = setTimeout(() => idle.controller.abort(), idle.limitMs)
  idle.timer.unref?.()
}

/** Arm, once, the bound after which the coordinator's turn is interrupted despite a verified terminal outcome. */
function startSummaryGrace(entry: ActiveTask): void {
  if (entry.summaryTimer !== undefined) {
    return
  }
  entry.summaryTimer = setTimeout(
    () => entry.turnExpiry.abort(),
    entry.task.summaryGraceMs ?? TERMINAL_SUMMARY_GRACE_MS,
  )
  entry.summaryTimer.unref?.()
}

/**
 * The `action` values of the `task` tool: the one spelling the schema enum, the validator, the
 * prompts and the repair prompt all share.
 */
const TASK_ACTION = { advance: "advance", architect: "architect" } as const

type TaskAction = (typeof TASK_ACTION)[keyof typeof TASK_ACTION]

function taskRequest(input: unknown): { action: TaskAction; instructions: string } {
  if (
    !isPlainRecord(input) ||
    Object.keys(input).some((key) => key !== "action" && key !== "instructions")
  ) {
    throw new Error("refused: task requests accept only action and instructions")
  }
  const request = input as { action?: unknown; instructions?: unknown }
  if (request.action !== TASK_ACTION.advance && request.action !== TASK_ACTION.architect) {
    throw new Error(
      `refused: task action must be ${TASK_ACTION.advance} or ${TASK_ACTION.architect}`,
    )
  }
  const instructions = request.instructions ?? ""
  const remedy =
    "; the host already forwards the complete failure history and role evidence, so send only a short corrective direction, never pasted reports, logs or code (code belongs in the checkout)"
  if (typeof instructions !== "string") {
    throw new Error(
      `refused: task instructions must be a string of at most ${TASK_INSTRUCTIONS_LIMIT} characters${remedy}`,
    )
  }
  if (instructions.length > TASK_INSTRUCTIONS_LIMIT) {
    throw new Error(
      `refused: task instructions must be a string of at most ${TASK_INSTRUCTIONS_LIMIT} characters (received ${instructions.length})${remedy}`,
    )
  }
  return { action: request.action, instructions }
}

async function performTaskAction(
  entry: ActiveTask,
  request: ReturnType<typeof taskRequest>,
  signal: AbortSignal,
): Promise<TaskProgress> {
  if (request.action === TASK_ACTION.architect) {
    if (entry.driver.escalate) {
      const progress = await entry.driver.escalate(request.instructions, signal)
      entry.progress = progress
      return progress
    }
    if (entry.progress.stage !== "develop" || entry.consulted) {
      throw new Error("refused: one architect consultation is allowed before each developer pass")
    }
    entry.consulted = true
    const evidence = await consultArchitect(entry, request.instructions, signal)
    return { ...entry.progress, evidence }
  }
  const progress = await entry.driver.advance(request.instructions, signal)
  entry.progress = progress
  entry.consulted = false
  return progress
}

/**
 * A driver failure from {@link driveTaskOrchestrator}; `cause` is the driver error.
 * `coordinatorFinished` records whether the coordinator session was confirmed
 * finished afterwards, so callers never finish it twice; when it was not,
 * `cleanupError` holds the finish failure and the message names both, the
 * driver failure first, so the caller can retry the finish.
 */
class TaskOrchestratorFailure extends Error {
  readonly coordinatorFinished: boolean
  readonly cleanupError?: unknown

  constructor(driverError: unknown, cleanup: { error: unknown } | undefined) {
    let message: string
    if (cleanup === undefined) {
      message = errorMessage(driverError)
    } else {
      message = `${errorMessage(driverError)}\nTask orchestrator cleanup also failed: ${errorMessage(cleanup.error)}`
    }
    super(message, { cause: driverError })
    this.name = "TaskOrchestratorFailure"
    this.coordinatorFinished = cleanup === undefined
    if (cleanup !== undefined) {
      this.cleanupError = cleanup.error
    }
  }
}

/** A driven task's verified terminal result. */
interface TaskDriveResult {
  outcome: { ok: boolean; detail: string }
  summary: string
  /**
   * Set when the coordinator session could not be confirmed finished after the
   * task reached its verified terminal outcome; the outcome stays authoritative
   * and the caller decides how the unconfirmed finish is reported or retried.
   */
  cleanupError?: unknown
}

/**
 * Keep the orchestrator's model/tool loop alive for the entire task, adopting only verified results.
 * The coordinator is always finished once the drive settles; its binding is released only after any in-flight host work has settled.
 * @returns The verified outcome, including one an in-flight action recorded after the coordinator drive failed, carrying any coordinator finish failure as {@link TaskDriveResult.cleanupError}.
 * @throws {TaskOrchestratorFailure} When the driver failed before the task reached a verified terminal outcome, recording whether the coordinator finish was confirmed.
 */
async function driveTaskOrchestrator(
  task: TaskOrchestrator,
  driver: TaskDriver,
): Promise<TaskDriveResult> {
  const entries = activeTasks()
  if (entries.has(task.id)) {
    throw new Error("refused: task orchestrator is already bound")
  }
  const entry: ActiveTask = {
    task,
    driver,
    progress: driver.initial,
    busy: false,
    consulted: false,
    controller: new AbortController(),
    turnExpiry: new AbortController(),
  }
  entries.set(task.id, entry)
  const driven = await settled(driveBoundTask(entry))
  clearTimeout(entry.summaryTimer)
  entry.controller.abort()
  const cleanup = await settled(finishRoleSession(task.api, task.parentId, task.id))
  // Cancellation must settle the tool's host work before its binding or checkout can be released.
  await entry.pending?.catch(() => undefined)
  entries.delete(task.id)
  let result: TaskDriveResult
  if ("error" in driven) {
    const late = settledTerminalResult(entry, driven.error)
    if (late === undefined) {
      let cleanupFailure: { error: unknown } | undefined
      if ("error" in cleanup) {
        cleanupFailure = cleanup
      }
      throw new TaskOrchestratorFailure(driven.error, cleanupFailure)
    }
    result = late
  } else {
    result = driven.value
  }
  if ("error" in cleanup) {
    return { ...result, cleanupError: cleanup.error }
  }
  return result
}

/**
 * Adopt a verified terminal outcome that an in-flight tool action recorded
 * only after the coordinator drive itself failed: the host already landed or
 * failed the task, so the coordinator failure only costs its summary.
 * @returns The verified result, or `undefined` when the task never reached a terminal outcome.
 */
function settledTerminalResult(entry: ActiveTask, error: unknown): TaskDriveResult | undefined {
  const { done, outcome } = entry.progress
  if (!(done && outcome)) {
    return undefined
  }
  return { outcome, summary: `Orchestrator summary unavailable: ${errorMessage(error)}` }
}

async function driveBoundTask(entry: ActiveTask) {
  const { task } = entry
  const taskTool = permissionCallName(task.toolCalling, MAKINA_PERMISSIONS.task)
  const prompt =
    task.protocol ??
    `You are the task orchestrator for ${task.slug}, reporting to the main chat; own this task from start to finish in this conversation.
Call ${taskTool} with action="${TASK_ACTION.advance}" to run the next host-authorized stage, then read its evidence and call it again until done=true; remain in this model/tool loop and do not end your turn before a terminal result.
The tool spawns and awaits YOUR developer/reviewer children, runs gates, and lands accepted work; the main chat only schedules tasks and waits for your final report.
Before a developer pass, optionally call ${taskTool} with action="${TASK_ACTION.architect}" and a focused question for one read-only architecture consultation.
When a developer fails, read its reason, attempted approaches, and failed checks, then send a specific corrective direction in instructions for the fresh developer, never blindly repeat the previous request; never copy that evidence, reports, logs or code into instructions, because the host forwards the complete failure history on every retry.
The host retains and forwards the complete failure history on every retry; stage="architect" means action="${TASK_ACTION.advance}" delegates implementation directly to the assigned architect (from the start for architect-owned packets, immediately for reported plan/authority blockers, repeated/deadline gate failures or exhausted review delivery, or after developer retries for takeover), who must address the task itself rather than advise or spawn another developer. Architect authority permits in-scope resolution, never plan-record edits, model substitution, self-approval or gate bypass; never direct the architect to edit plan records, because the host restores them. A genuinely contradictory contract must stop with blocker: plan evidence; the host then escalates it once to a plan amendment architect and returns the task to its architect under the amended contract.
Keep instructions to a short focus on the approved packet and actual findings, at most ${TASK_INSTRUCTIONS_LIMIT} characters; never implement, edit, run shell commands, spawn native subagents, or claim acceptance yourself.
After done=true, report the verified outcome concisely upwards and stop; do not rerun a terminal task.

# Initial stage
${entry.progress.stage}

# Initial evidence
${entry.progress.evidence}

# Approved task context
${task.brief}`
  // A prompt failure after a verified outcome reaches settledTerminalResult, which adopts it.
  let summary = await coordinatorTurn(entry, prompt, task.turns.attachments)
  if (!entry.progress.done) {
    summary = await coordinatorTurn(
      entry,
      `Your task is still at ${entry.progress.stage}, not finished; continue calling ${taskTool}(action="${TASK_ACTION.advance}") until done=true, then report its verified outcome.`,
    )
  }
  if (!(entry.progress.done && entry.progress.outcome)) {
    let choice: string
    if (entry.poisoned) {
      choice = `: ${entry.poisoned}`
    } else {
      choice = ""
    }
    throw new Error(
      `task ${task.slug}: orchestrator ended before its task reached a verified terminal state${choice}`,
    )
  }
  return { outcome: entry.progress.outcome, summary }
}

/**
 * One coordinator model turn, bounded by the run signal, the terminal-outcome grace and the
 * idle limit. An idle turn is interrupted and re-prompted to drive the tool, at most
 * {@link MAX_IDLE_RESTARTS} times.
 * @throws {Error} When the coordinator stayed idle through every restart.
 */
function coordinatorTurn(
  entry: ActiveTask,
  text: string,
  attachments?: PromptOptions["attachments"],
): Promise<string> {
  const { task } = entry
  const taskTool = permissionCallName(task.toolCalling, MAKINA_PERMISSIONS.task)
  let prompt = text
  let turnAttachments = attachments
  return repeatSequentially(async (restarts) => {
    const idle: NonNullable<ActiveTask["idle"]> = {
      controller: new AbortController(),
      limitMs: task.idleLimitMs ?? TASK_IDLE_LIMIT_MS,
    }
    entry.idle = idle
    armIdleWatch(entry)
    const signals = [task.turns.signal, entry.turnExpiry.signal, idle.controller.signal].filter(
      (candidate): candidate is AbortSignal => candidate !== undefined,
    )
    try {
      return await promptAndExtract(task.api, task.id, prompt, {
        ...task.turns,
        turnLimitMs: null,
        attachments: turnAttachments,
        signal: AbortSignal.any(signals),
      })
    } catch (error) {
      const idled =
        idle.controller.signal.aborted &&
        !entry.progress.done &&
        !task.turns.signal?.aborted &&
        !entry.turnExpiry.signal.aborted
      if (!idled) {
        throw error
      }
      if (restarts >= MAX_IDLE_RESTARTS) {
        throw new Error(
          `task ${task.slug}: orchestrator made no ${taskTool} call for ${idle.limitMs} ms, ${restarts + 1} times`,
          { cause: error },
        )
      }
      prompt = `You made no ${taskTool} call for ${idle.limitMs} ms and were interrupted. Your task is at ${entry.progress.stage}; do not wait, poll or sleep: call ${taskTool}(action="${TASK_ACTION.advance}") now.`
      turnAttachments = undefined
      return REPEAT
    } finally {
      clearTimeout(idle.timer)
    }
  })
}

/** Advertise the current task stage both in the subagent list and to the main coordinator. */
async function orchestratorStage(task: TaskOrchestrator, stage: string): Promise<void> {
  await taskSessionTitle(
    task.api,
    task.parentId,
    task.id,
    `Task orchestrator: ${task.file ?? task.slug} — ${stage} · ${task.spawn.model}`,
  )
  await roleMilestone(task.api, task.parentId, `Task ${task.slug}: ${stage}.`, {
    [CHILD_SESSION_ID_KEY]: task.id,
    task: task.slug,
    role: "orchestrator",
    stage,
  })
}

/**
 * Run the one read-only architecture consultation. The architect keeps its
 * unrestricted host permissions, so read-only scope is enforced by host
 * snapshots: the checkout's HEAD, branch, index, working tree and untracked
 * files must be unchanged after the turn, whether it replied or failed.
 * @throws {Error} When the consultation changed the checkout; its advice is never returned as evidence.
 */
async function consultArchitect(
  entry: ActiveTask,
  question: string,
  signal: AbortSignal,
): Promise<string> {
  const { task } = entry
  const before = await checkoutState(task.worktree)
  // Role-scoped API, with the coordinator's stop-monitor registration.
  const tracked = {
    api: taskRoleApi(task.api, task.id),
    trackSession: task.trackSession,
    untrackSession: task.untrackSession,
  }
  const { api } = tracked
  const id = await spawnTrackedSession(tracked, {
    ...task.spawn,
    [PARENT_ID_KEY]: task.id,
    directory: task.worktree,
    title: `Architect: ${task.file ?? task.slug}`,
    model: task.architectModel,
    verification: task.architectGates ?? [],
    unrestrictedVerification: true,
    // The consultation is read-only: edits, delegation and lifecycle runs are denied up front.
    permissions: readOnlyArchitectRules(),
  })
  const outcome = await settled(
    promptAndExtract(
      api,
      id,
      `You are a read-only task architect advising the task orchestrator; do not implement, edit, approve, or spawn agents; you are exempt from worker verification restrictions and may run bounded shell diagnostics or heavy checks when needed, preserving host-owned Git and plan-record boundaries.\n\n${task.brief}\n\nQuestion:\n${question}`,
      { ...task.turns, signal },
    ),
  )
  let turnError: unknown
  if ("error" in outcome) {
    turnError = outcome.error
  } else {
    turnError = undefined
  }
  // Interrupt the architect before judging the checkout so it cannot keep mutating it.
  const cleanup = await settled(finishTrackedSession(tracked, task.id, id))
  if ("error" in cleanup) {
    await refuseUnconfirmedConsultation(entry, { id, before, cleanup: cleanup.error, turnError })
  }
  await assertReadOnlyConsultation(entry, before, turnError)
  if ("error" in outcome) {
    throw outcome.error
  }
  return excerpt(outcome.value, MAX_ROLE_SUMMARY_CHARACTERS)
}

/**
 * An architect whose interruption the host could not confirm may still be
 * editing the checkout, so a restore that verifies now proves nothing about
 * later state. The binding is poisoned before the checkout is judged, the
 * judgment still runs (restoring or recording a detected mutation), and the
 * action is always refused with every underlying failure as its cause.
 * @throws {Error} Always; the poisoned binding refuses every later action.
 */
async function refuseUnconfirmedConsultation(
  entry: ActiveTask,
  failure: { id: string; before: CheckoutState; cleanup: unknown; turnError: unknown },
): Promise<never> {
  const { id, before, turnError } = failure
  const cleanup = failure.cleanup ?? new Error("role session cleanup failed without a reason")
  const unconfirmed = `the read-only architect consultation session ${id} could not be confirmed stopped (${errorMessage(cleanup)}); the task stops for authorized recovery`
  entry.poisoned = unconfirmed
  const causes = [cleanup, turnError]
  try {
    await assertReadOnlyConsultation(entry, before, turnError)
  } catch (mutation) {
    causes.push(mutation)
  }
  // An unrestorable mutation re-poisons the binding; keep both reasons, never neither.
  if (entry.poisoned !== unconfirmed) {
    entry.poisoned = `${unconfirmed}; also ${entry.poisoned}`
  }
  throw new Error(`refused: ${entry.poisoned}`, {
    cause: new AggregateError(
      causes.filter((cause) => cause !== undefined),
      "architect consultation cleanup failed",
    ),
  })
}

/**
 * Fail closed when a consultation changed the checkout. A previously clean
 * checkout is restored exactly (branch, HEAD, tracked and non-ignored
 * untracked files) and the action is refused; a mutation the host cannot undo
 * poisons the binding so the task stops instead of building on it.
 */
async function assertReadOnlyConsultation(
  entry: ActiveTask,
  before: CheckoutState,
  cause: unknown,
): Promise<void> {
  const { worktree } = entry.task
  const after = await checkoutState(worktree)
  if (sameCheckout(before, after)) {
    return
  }
  const detail = `the read-only architect consultation changed the task checkout ${worktree} (HEAD ${shortOid(before.head)} -> ${shortOid(after.head)}${(before.branch !== after.branch && `, ${branchLabel(before.branch)} -> ${branchLabel(after.branch)}`) || ""})`
  if (await restoreCheckout(worktree, before, { allowDetached: true })) {
    throw new Error(
      `refused: ${detail}; the host restored the pre-consultation checkout and its advice is not evidence`,
      { cause },
    )
  }
  entry.poisoned = `${detail} and the host could not restore it; the task stops for authorized recovery`
  throw new Error(`refused: ${entry.poisoned}`, { cause })
}

/** Terminal stage label: a stopped task is resumable, never reported as failed. */
function outcomeStage(outcome: { ok: boolean; stopped?: boolean }): "done" | "failed" | "stopped" {
  if (outcome.ok) {
    return "done"
  }
  if (outcome.stopped) {
    return "stopped"
  }
  return "failed"
}

/** Report the actual task outcome and the active orchestrator's own final reply, not a new relay turn. */
async function finishTaskOrchestrator(
  task: TaskOrchestrator,
  outcome: { ok: boolean; detail: string; stopped?: boolean },
  summary: string,
): Promise<void> {
  const stage = outcomeStage(outcome)
  await orchestratorStage(task, stage)
  const warnings = forwardActivityWarnings(task.api, task.id, task.parentId)
  await roleMilestone(
    task.api,
    task.parentId,
    `Task ${task.slug} ${stage}: ${outcome.detail}\n${excerpt(summary, MAX_ROLE_SUMMARY_CHARACTERS)}${(warnings.length > 0 && `\nTask activity warning(s): ${warnings.join("; ")}`) || ""}`,
    { [CHILD_SESSION_ID_KEY]: task.id, task: task.slug, role: "orchestrator", stage },
  )
}

export type { TaskDriveResult, TaskDriver, TaskOrchestrator, TaskProgress }
export {
  driveTaskOrchestrator,
  executeTaskAction,
  finishTaskOrchestrator,
  orchestratorStage,
  TASK_ACTION,
  TASK_INSTRUCTIONS_LIMIT,
  TaskOrchestratorFailure,
}
