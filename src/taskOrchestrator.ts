/** The task orchestrator's drive: its bound model/tool loop, idle restarts and verified terminal result. */
import { errorMessage } from "./errorMessage.ts"
import { settled } from "./factoryRoleSessions.ts"
import { MAKINA_PERMISSIONS, permissionCallName } from "./permissions.ts"
import { codeModeCallRule, ruleLine } from "./promptsRules.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { finishRoleSession } from "./roleFinish.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import type { PromptOptions } from "./sessions.ts"
import { activeTasks, armIdleWatch } from "./taskAction.ts"
import {
  type ActiveTask,
  TASK_ACTION,
  TASK_IDLE_LIMIT_MS,
  TASK_INSTRUCTIONS_LIMIT,
  type TaskDriver,
  type TaskOrchestrator,
} from "./taskOrchestratorTypes.ts"

/** Idle interruptions tolerated per coordinator before the task fails rather than re-prompt again. */
const MAX_IDLE_RESTARTS = 2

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
  outcome: { ok: boolean; detail: string; questions?: readonly string[] }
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
Call ${taskTool} with action="${TASK_ACTION.advance}" to run the next host-authorized stage, then read its evidence and call it again until done=true; remain in this model/tool loop and do not end your turn before a terminal result.${ruleLine(codeModeCallRule(task.toolCalling))}
The tool spawns and awaits YOUR developer/reviewer children, runs gates, and lands accepted work; the main chat only schedules tasks and waits for your final report.
Before a developer pass, optionally call ${taskTool} with action="${TASK_ACTION.architect}" and a focused question for one read-only architecture consultation.
When a developer fails, read its reason, attempted approaches, and failed checks, then send a specific corrective direction in instructions for the fresh developer, never blindly repeat the previous request and never direct it beyond its task's touches or tools; never copy that evidence, reports, logs or code into instructions, because the host forwards the complete failure history on every retry.
The host retains and forwards the complete failure history on every retry; stage="architect" means action="${TASK_ACTION.advance}" delegates implementation directly to the assigned architect (from the start for architect-owned packets, for repeated/deadline gate failures or exhausted review delivery, after developer retries for takeover, or when the host's one architect consultation on a developer's FAILED report finds no developer path; a consultation that finds one returns the task to a fresh developer with the architect's direction instead), who must address the task itself rather than advise or spawn another developer. Architect authority permits in-scope resolution, never plan-record edits, model substitution, self-approval or gate bypass; never direct the architect to edit plan records, because the host restores them. A genuinely contradictory contract must stop with blocker: plan evidence; the host then escalates it once to a plan amendment architect and returns the task to its architect under the amended contract.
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

export type { TaskDriveResult }
export { driveTaskOrchestrator, TaskOrchestratorFailure }
