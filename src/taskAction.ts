/** The task tool's action: live orchestrator bindings, request validation and the coordinator's idle and grace timers. */
import { excerpt } from "./excerpt.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { isPlainRecord } from "./record.ts"
import { consultArchitect } from "./taskConsultation.ts"
import {
  type ActiveTask,
  MAX_TASK_EVIDENCE_CHARACTERS,
  TASK_ACTION,
  TASK_INSTRUCTIONS_LIMIT,
  type TaskAction,
  type TaskProgress,
  TERMINAL_SUMMARY_GRACE_MS,
} from "./taskOrchestratorTypes.ts"

// Root-location plugin instances and hot reloads must share the same live task bindings.
function activeTasks(): Map<string, ActiveTask> {
  return reloadSafeRegistry("active-task-orchestrators", () => new Map<string, ActiveTask>())
}

/**
 * The progress a task tool result carries, its evidence bounded: a long failure history would
 * exceed what a host hands a model as one tool result, and then the coordinator could not read
 * even the stage. The host forwards the complete history to the worker itself.
 */
function boundedProgress(progress: TaskProgress): TaskProgress {
  const bounded = {
    ...progress,
    evidence: excerpt(progress.evidence, MAX_TASK_EVIDENCE_CHARACTERS),
  }
  if (progress.outcome === undefined) {
    return bounded
  }
  const detail = excerpt(progress.outcome.detail, MAX_TASK_EVIDENCE_CHARACTERS)
  return { ...bounded, outcome: { ...progress.outcome, detail } }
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

export { activeTasks, armIdleWatch, boundedProgress, executeTaskAction }
