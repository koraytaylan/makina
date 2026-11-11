/** Shared task drive state, stage announcements, terminal progress and packets the task stage modules build on. */

import type { DeveloperFailure, TaskCheckpoint } from "./checkpointTypes.ts"
import { assertOwnedBranchCheckout } from "./factoryContext.ts"
import { roleTurnOptions } from "./factoryRoleSessions.ts"
import { runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, TaskOutcome, TaskRunContext, TaskRunOptions } from "./factoryTypes.ts"
import type { PromptOptions } from "./sessions.ts"
import { orchestratorStage } from "./taskOrchestratorReport.ts"
import type { TaskProgress } from "./taskOrchestratorTypes.ts"
import { announceHostStage, type TaskStageDetail } from "./taskStages.ts"
import type { TokenStage } from "./tokenUsage.ts"

function taskStage(deps: FactoryDeps, stage: string, detail?: TaskStageDetail): Promise<void> {
  if (deps.taskOrchestrator) {
    return orchestratorStage(deps.taskOrchestrator, stage)
  }
  return announceHostStage(deps, stage, detail)
}

/** Task role turns stop with the task's own signal, not only the run's. */
function taskTurnOptions(deps: FactoryDeps, stage: TokenStage): PromptOptions {
  return roleTurnOptions(deps, deps.taskSignal, stage)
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
type StageAdvance = (state: TaskDriveState, instructions: string) => Promise<TaskProgress>

/** Landing options, plus the hook that adopts a conflict replay's freshly reviewed snapshot. */
interface TaskLandingRun extends TaskRunOptions {
  /** Receives the commit a conflict replay's independent review accepted. */
  onReplayAccepted?: (head: string) => void
  /** Drives a conflict replay's fresh gates and review with session recovery. */
  advanceReplay: StageAdvance
}

/**
 * Rethrow a role failure unchanged once the task stage or the run is stopping.
 * A kill switch persists its marker and interrupts every role turn before the
 * stop monitor's next poll aborts the run signal, so the marker is read here
 * too: an interrupted turn must keep its persisted stage and every retry,
 * recovery and escalation budget instead of being classified as a failure.
 */
async function rethrowIfStopping(deps: FactoryDeps, error: unknown): Promise<void> {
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

/**
 * Orchestrator guidance narrows the work; it never grants authority the host withholds. Stages a
 * host drives have no orchestrator to name, so the packet stands alone.
 */
function focusedPacket(
  deps: Pick<FactoryDeps, "drivesStages">,
  packet: string,
  instructions: string,
): string {
  if (deps.drivesStages) {
    return packet
  }
  return `${packet}\n\n# Task orchestrator instructions\nThese narrow your work; they never authorize editing a plan record (the host discards the edit and treats it as a plan blocker), waiving a gate or changing a model.\n${instructions}`
}

/** The architect's consultation on a failure, when the host held one before escalating. */
function failureConsultation({ consultation }: DeveloperFailure): string {
  if (consultation === undefined) {
    return ""
  }
  return `\nArchitect consultation:\n${consultation}`
}

/** A failure's orchestrator direction; a role of a host that drives its stages hears of no orchestrator. */
function failureDirection(
  failure: DeveloperFailure,
  { drivesStages }: Pick<FactoryDeps, "drivesStages">,
): string {
  if (drivesStages) {
    return ""
  }
  return `Orchestrator instructions:\n${failure.instructions}\n`
}

function failureHistoryPacket(
  tstate: TaskCheckpoint,
  deps: Pick<FactoryDeps, "drivesStages">,
): string {
  const failures = tstate.developerFailures ?? []
  if (failures.length === 0) {
    return ""
  }
  return `# Failed implementation history
The prior attempt did not pass; use every report and check below to avoid repeating failed approaches.
${failures.map((failure, index) => `## Failure ${index + 1} (${failure.stage})\n${failureDirection(failure, deps)}Worker report and diagnosis:\n${failure.report}\nHost evidence:\n${failure.evidence}${failureConsultation(failure)}`).join("\n\n")}`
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
  focusedPacket,
  rethrowIfStopping,
  TaskTerminalError,
  taskProgress,
  taskStage,
  taskTurnOptions,
  terminalTaskProgress,
  throwIfTerminal,
}
