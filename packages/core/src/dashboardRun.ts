import { LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import { PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { admissionIsLive, repairIsLive, runLockIsLive, selfRepairIsLive } from "./checkpointLock.ts"
import { stopRequested } from "./checkpointStop.ts"
import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { APPROVE_COMMAND_NAME, REPAIR_COMMAND_NAME } from "./commandText.ts"
import { noLockEntries, type startLockScan } from "./dashboardLocks.ts"
import {
  type DashboardPlan,
  type ObservedRunState,
  RUN_STATE_LABELS,
  type RunState,
  type RunStateLabel,
  type TaskCompletionCounts,
} from "./dashboardTypes.ts"
import { truncateReason } from "./dashboardWaveLabels.ts"
import { plainFailureCause } from "./errorMessage.ts"
import { PLAN_STATUS_DOCUMENT } from "./planPaths.ts"
import { IN_REVIEW_TITLE, inReviewNote, type ReviewFields, reviewReason } from "./runInReview.ts"
import { runTokenStages, runTokens } from "./runTokens.ts"

/** Run states in which a live run is doing host work: activity is reported and no state suffix is shown. */
const LIVE_RUN_STATES: ReadonlySet<RunState> = new Set(["running", "integrating"])

/**
 * Run states whose status names the cause (the stop, failure or lock reason, or the request a run in
 * review awaits), so a run that is not live is never unexplained.
 */
const REASON_RUN_STATES: ReadonlySet<RunState> = new Set([
  "stopped",
  "failed",
  "review",
  "interrupted",
  "unverified",
])

/**
 * The one cause every TUI surface shows for a run: an unverifiable lock first, then the request a
 * run in review awaits, then the checkpoint's stop and failure reasons, and finally why host records
 * (the checkpoint, or plan documents and packets) could not be read.
 */
function runReason(
  lockError: string | undefined,
  checkpoint: (Pick<Checkpoint, "stopReason" | "failureReason"> & ReviewFields) | undefined,
  readError?: string,
): string | undefined {
  return (
    lockError ??
    reviewReason(checkpoint) ??
    checkpoint?.stopReason ??
    checkpoint?.failureReason ??
    readError
  )
}

/** Count runnable tasks complete, including landed work from an earlier run. */
function taskCompletionCounts(
  tasks: readonly { id: string; gated?: boolean; status?: string }[],
  checkpointTasks: Record<string, { stage: string } | undefined>,
): TaskCompletionCounts {
  const runnable = tasks.filter((task) => !task.gated)
  return {
    completed: runnable.filter(
      (task) => task.status === "done" || checkpointTasks[task.id]?.stage === "done",
    ).length,
    total: runnable.length,
  }
}

/**
 * Wall-clock time a task has been worked on: first start to landing or failure,
 * or to `end` (now for a live run, the last checkpoint save otherwise) while it
 * is unsettled. A settled task from before timing was recorded has none.
 */
function taskElapsedMs(state: TaskCheckpoint, end: number): number | undefined {
  if (state.startedAt === undefined) {
    return undefined
  }
  const settled = state.stage === "done" || state.stage === "failed"
  let finish = state.finishedAt
  if (finish === undefined && !settled) {
    finish = end
  }
  if (finish === undefined) {
    return undefined
  }
  return Math.max(0, finish - state.startedAt)
}

/** Wall-clock time since the run first started, to `end` (see {@link taskElapsedMs}). */
function runElapsedMs(checkpoint: Pick<Checkpoint, "startedAt">, end: number): number {
  return Math.max(0, end - checkpoint.startedAt)
}

/**
 * The clock end tasks are timed to (now while the run may be live, its last
 * save otherwise) and the plan-level time and token fields of a loaded run.
 */
function runMetrics(
  checkpoint: Checkpoint | undefined,
  execution: RunStateLabel,
): { end: number; metrics: Pick<DashboardPlan, "elapsedMs" | "tokens" | "tokenStages"> } {
  if (!checkpoint) {
    return { end: Date.now(), metrics: {} }
  }
  let end: number
  if (executionMayBeLive(execution)) {
    end = Date.now()
  } else {
    end = checkpoint.updatedAt
  }
  const tokens = runTokens(checkpoint)
  const tokenStages = runTokenStages(checkpoint)
  return {
    end,
    metrics: {
      elapsedMs: runElapsedMs(checkpoint, end),
      ...(tokens && { tokens }),
      ...(tokenStages && { tokenStages }),
    },
  }
}

/** Return settled checkpoint phase without probing lock files, or `interrupted` when no phase finished. */
function settledRunState(checkpoint: Checkpoint | undefined): ObservedRunState {
  const phase = checkpoint?.phase
  if (phase === "stopped" || phase === "failed" || phase === "landed" || phase === "review") {
    return { state: phase }
  }
  return { state: "interrupted" }
}

/**
 * The state of a plan whose run lock is held. The lock is not the task pool's alone: a start being
 * admitted holds it through its readiness proof, whatever an earlier run saved, and an automatic
 * repair holds it for its own proofs of the saved run.
 */
async function heldRunState(
  root: string,
  slug: string,
  checkpoint: Checkpoint | undefined,
): Promise<ObservedRunState> {
  if (checkpoint?.phase === "stopping" || (await stopRequested(root, slug))) {
    return { state: "stopping" }
  }
  if (await admissionIsLive(root, slug)) {
    return { state: "starting" }
  }
  if (await selfRepairIsLive(root, slug, { requireOwner: true })) {
    return { state: "repairing" }
  }
  if (checkpoint?.phase === "integrating") {
    return { state: "integrating" }
  }
  return { state: "running" }
}

/**
 * Probe the host run lock and derive the shared run state. A lock whose owner
 * cannot be determined is reported as `unverified` with its cause rather than
 * silently mapped to a dead run; the invoking chat's activity is never evidence.
 */
async function observeRunState(
  root: string,
  slug: string,
  checkpoint: Checkpoint | undefined,
  locks?: ReturnType<typeof startLockScan>,
): Promise<ObservedRunState> {
  if (await noLockEntries(root, slug, locks)) {
    return settledRunState(checkpoint)
  }
  try {
    // A manual repair can hold a run lock for its own proofs and inherit a previous run's stop.
    if (await repairIsLive(root, slug, { requireOwner: true })) {
      return { state: "repairing", manualRepair: true }
    }
    if (await runLockIsLive(root, slug)) {
      return await heldRunState(root, slug, checkpoint)
    }
    // An automatic repair (of a failed run or of a refused start) and a start being admitted hold
    // their own locks before the run lock exists; a person must see them live, never offered a start.
    const before = await liveBeforeRun(root, slug)
    if (before) {
      if (await stopRequested(root, slug)) {
        return { state: "stopping" }
      }
      return { state: before }
    }
  } catch (error) {
    return { state: "unverified", lockError: plainFailureCause(error) }
  }
  return settledRunState(checkpoint)
}

/** The live work that holds a plan before its run lock exists: its automatic repair, then a start being admitted. */
async function liveBeforeRun(
  root: string,
  slug: string,
): Promise<"repairing" | "starting" | undefined> {
  if (await selfRepairIsLive(root, slug, { requireOwner: true })) {
    return "repairing"
  }
  if (await admissionIsLive(root, slug)) {
    return "starting"
  }
  return undefined
}

/** True when a run may still be active, so starting another is refused. */
function executionMayBeLive(execution: RunStateLabel): boolean {
  return (
    execution === "running" ||
    execution === "repairing" ||
    execution === "starting" ||
    execution === "stop requested" ||
    execution === "lock unverified"
  )
}

/**
 * True when the run's own task pool is working: the only executions in which a task's
 * saved in-flight stage means a role is on it. A repair, a start still being admitted, an
 * unverified lock and every settled run hold stages from an earlier pool that nothing drives.
 */
function executionRunsTasks(execution: RunStateLabel): boolean {
  return execution === "running" || execution === "stop requested"
}

function planExecution(
  state: RunState | undefined,
  checkpoint: Checkpoint | undefined,
  checkpointError: string | undefined,
): RunStateLabel {
  if (state === undefined) {
    return "not started"
  }
  if (!checkpoint && state === "interrupted") {
    if (checkpointError) {
      return "unreadable"
    }
    return "not started"
  }
  return RUN_STATE_LABELS[state]
}

/** A stop marker is useful while a run is live or its lock owner cannot be verified. */
function canRequestStop(plan: DashboardPlan | undefined): boolean {
  return (
    plan?.execution === "running" ||
    plan?.execution === "repairing" ||
    plan?.execution === "starting" ||
    plan?.execution === "lock unverified"
  )
}

/** The refusal title of a plan that waits only on its dependencies. */
const DEPENDENCY_BLOCKED_TITLE = "Blocked by dependencies"

/** Why `plan` cannot be run from the dashboard, or undefined when a run may be requested. */
function runRefusal(plan: DashboardPlan): { title?: string; message: string } | undefined {
  if (plan.staged) {
    return { title: "Proposal not runnable", message: proposalRefusal(plan) }
  }
  if (plan.execution === "lock unverified") {
    return {
      title: "Run lock unverified",
      message: `${plan.slug} cannot start: ${truncateReason(plan.lockError ?? "lock owner could not be verified")}`,
    }
  }
  if (plan.execution === "stop requested") {
    return { message: `${plan.slug} is stopping; wait for the stop to finish.` }
  }
  if (plan.execution === "starting") {
    return { message: `${plan.slug} is already starting.` }
  }
  if (executionMayBeLive(plan.execution)) {
    return { message: `${plan.slug} is already running.` }
  }
  if (plan.checkpointError !== undefined || plan.execution === "unreadable") {
    return {
      title: "Checkpoint unreadable",
      message: `${plan.slug} cannot start: ${truncateReason(plan.checkpointError ?? "the checkpoint cannot be read")}`,
    }
  }
  if (plan.execution === "complete") {
    return { title: "Nothing to run", message: `${plan.slug} has already landed.` }
  }
  if (plan.execution === RUN_STATE_LABELS.review) {
    return { title: IN_REVIEW_TITLE, message: `${plan.slug} is ${inReviewNote(plan.checkpoint)}` }
  }
  if (plan.readError !== undefined) {
    return { title: "Plan unreadable", message: `${plan.slug} cannot start: ${plan.readError}` }
  }
  if (plan.dependencyBlockers !== undefined) {
    return {
      title: DEPENDENCY_BLOCKED_TITLE,
      message: `${plan.slug} cannot start yet: ${plan.dependencyBlockers.join("; ")}`,
    }
  }
  if (plan.status === "completed") {
    return {
      title: "Nothing to run",
      message: `${plan.slug} is already marked completed in ${PLAN_STATUS_DOCUMENT}.`,
    }
  }
  return undefined
}

/** The scheduler and both dashboards use the same start decision. */
function offeredForImplementation(plan: DashboardPlan): boolean {
  return runRefusal(plan) === undefined
}

/** Work the scheduler still owes or cannot verify, including plans held for a person. */
function unfinishedPlan(plan: DashboardPlan): boolean {
  return (
    !plan.staged &&
    plan.execution !== "complete" &&
    (plan.readError !== undefined ||
      plan.checkpointError !== undefined ||
      plan.execution === "unreadable" ||
      executionMayBeLive(plan.execution) ||
      plan.execution === RUN_STATE_LABELS.review ||
      plan.dependencyBlockers !== undefined ||
      offeredForImplementation(plan))
  )
}

/** A planning branch's name without its `plans/` prefix, as the repair reference spells it. */
function branchSlug(branch: string | undefined): string {
  return (branch ?? "").slice(PLANNING_BRANCH_PREFIX.length)
}

function proposalRepairTarget(plan: Pick<DashboardPlan, "planningBranch" | "slug">): string {
  return `planning:${branchSlug(plan.planningBranch)}/${plan.slug}`
}

/** Name the exact approval command for a proposal, or why an invalid record cannot run. */
function proposalRefusal(plan: DashboardPlan): string {
  if (plan.planningChanged) {
    return `Changed since review: planning branch ${plan.planningBranch} moved after its independent review, so it cannot be approved; /${REPAIR_COMMAND_NAME} ${proposalRepairTarget(plan)} reviews it again`
  }
  if (plan.planningAuthoring) {
    return `Unreviewed: planning branch ${plan.planningBranch} has no independent review yet, so it cannot be approved; /${REPAIR_COMMAND_NAME} ${proposalRepairTarget(plan)} reviews it`
  }
  if (plan.planningBranch) {
    return `Pending approval: run /${APPROVE_COMMAND_NAME} ${plan.planningBranch}`
  }
  if (plan.checkpointError) {
    return `Not runnable: ${truncateReason(plan.checkpointError)}`
  }
  return `Legacy draft pending approval: run /${APPROVE_COMMAND_NAME} ${LEGACY_APPROVAL_PREFIX}${plan.slug}`
}

export {
  canRequestStop,
  DEPENDENCY_BLOCKED_TITLE,
  executionMayBeLive,
  executionRunsTasks,
  LIVE_RUN_STATES,
  observeRunState,
  offeredForImplementation,
  planExecution,
  proposalRepairTarget,
  REASON_RUN_STATES,
  runElapsedMs,
  runMetrics,
  runReason,
  runRefusal,
  taskCompletionCounts,
  taskElapsedMs,
  unfinishedPlan,
}
