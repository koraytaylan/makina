/** Shared task drive state, stage announcements, terminal progress and packets the task stage modules build on. */

import type { DeveloperFailure, TaskCheckpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import { assertOwnedBranchCheckout } from "./factoryContext.ts"
import { roleTurnOptions } from "./factoryRoleSessions.ts"
import { runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, TaskOutcome, TaskRunContext, TaskRunOptions } from "./factoryTypes.ts"
import { ignoreRejection } from "./noop.ts"
import { formatDuration } from "./progress.ts"
import { isFatalRunFault } from "./selfRepair.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { PromptOptions } from "./sessions.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import { announceHostStage, type TaskStageDetail } from "./taskStages.ts"
import type { TokenStage } from "./tokenUsage.ts"

function taskStage(deps: FactoryDeps, stage: string, detail?: TaskStageDetail): Promise<void> {
  return announceHostStage(deps, stage, detail)
}

/** Task role turns stop with the caller's signal (or the task's own signal), not only the run's. */
function taskTurnOptions(
  deps: FactoryDeps,
  stage: TokenStage,
  what: string,
  signal: AbortSignal | undefined = deps.taskSignal,
): PromptOptions {
  return {
    ...roleTurnOptions(deps, signal, stage),
    onNotice: (text) =>
      ignoreRejection(
        roleMilestone(deps.api, deps.invokingSessionID, `${what}: ${text}`, { stage: "wait" }),
      ),
    onWait: (elapsedMs) =>
      ignoreRejection(
        roleMilestone(
          deps.api,
          deps.invokingSessionID,
          `${what} still running after ${formatDuration(elapsedMs)}.`,
          { stage: "wait" },
        ),
      ),
  }
}

interface TaskDriveState {
  context: TaskRunContext
  stage: "develop" | "architect" | "gate" | "review" | "land"
  accepted: boolean
  acceptedHead?: string
  /** Review findings for the live architect's next turn; a replaced session reads them from the failure history. */
  reviewCorrection?: string
}

/**
 * Advance one drive state by a stage. Landing receives it so a conflict replay
 * drives fresh gates and review without importing the task driver.
 */
type StageAdvance = (state: TaskDriveState) => Promise<TaskProgress>

/** A conflict replay replaces the driver's accepted commit only after its own independent review. */
interface TaskLandingRun extends TaskRunOptions {
  readonly review: Pick<TaskDriveState, "acceptedHead">
  /** Drives a conflict replay's fresh gates and review with session recovery. */
  advanceReplay: StageAdvance
}

/**
 * A fatal host fault ends the run before any role retry, escalation or consultation.
 * A kill switch persists its marker and interrupts every role turn before the
 * stop monitor's next poll aborts the run signal, so the marker is read here
 * too: an interrupted turn must keep its persisted stage and every retry,
 * recovery and escalation budget instead of being classified as a failure.
 */
async function rethrowIfStopping(deps: FactoryDeps, error: unknown): Promise<void> {
  if (isFatalRunFault(error)) {
    throw error
  }
  deps.taskSignal?.throwIfAborted()
  if (await runStopRequested(deps)) {
    throw error
  }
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
  if (progress.done) {
    throw new TaskTerminalError(progress)
  }
}

function terminalTaskProgress(outcome: TaskOutcome): TaskProgress {
  let choice4: "done" | "failed"
  if (outcome.ok) {
    choice4 = "done"
  } else {
    choice4 = "failed"
  }
  return {
    stage: choice4,
    done: true,
    evidence: outcome.detail,
    outcome: { ok: outcome.ok, detail: outcome.detail },
  }
}

/** The architect's consultation on a failure, when the host held one before escalating. */
function failureConsultation({ consultation }: DeveloperFailure): string {
  if (consultation === undefined) {
    return ""
  }
  return `\nArchitect consultation:\n${consultation}`
}

/** The newest failed attempts a role packet quotes in full; an older one is counted, not quoted. */
const MAX_FAILURE_HISTORY_ENTRIES = 6

/**
 * The task's failed attempts for a role's packet: the newest {@link MAX_FAILURE_HISTORY_ENTRIES}
 * in full under their own numbers, the older ones counted. A task that failed through many repairs
 * otherwise hands every role every report since its first attempt.
 */
function failureHistoryPacket(tstate: TaskCheckpoint): string {
  const failures = tstate.developerFailures ?? []
  if (failures.length === 0) {
    return ""
  }
  const older = Math.max(0, failures.length - MAX_FAILURE_HISTORY_ENTRIES)
  let omitted = ""
  if (older > 0) {
    omitted = `\n${countOf(older, "earlier failure")} of this task are not quoted; the newest follow.`
  }
  return `# Failed implementation history
The prior attempt did not pass; use every report and check below to avoid repeating failed approaches.${omitted}
${failures
  .slice(older)
  .map(
    (failure, index) =>
      `## Failure ${older + index + 1} (${failure.stage})\nWorker report and diagnosis:\n${failure.report}\nHost evidence:\n${failure.evidence}${failureConsultation(failure)}`,
  )
  .join("\n\n")}`
}

/**
 * Require the task checkout to be on its owned task branch before the host
 * takes HEAD as the task's work. Landing merges what that branch holds, so a
 * role that switched branches or detached HEAD would otherwise have one tree
 * reviewed while another landed.
 */
async function assertOwnedTaskBranch(context: TaskRunContext, action: string): Promise<void> {
  await assertOwnedBranchCheckout({
    worktree: context.worktree,
    branch: context.taskBranch,
    subject: `task ${context.task.id} checkout`,
    action,
  })
}

export type { StageAdvance, TaskDriveState, TaskLandingRun }
export {
  assertOwnedTaskBranch,
  failureHistoryPacket,
  MAX_FAILURE_HISTORY_ENTRIES,
  rethrowIfStopping,
  TaskTerminalError,
  taskProgress,
  taskStage,
  taskTurnOptions,
  terminalTaskProgress,
  throwIfTerminal,
}
