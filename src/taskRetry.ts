/** Routes failed implementation: architect escalation, failure diagnosis and the developer, architect and takeover retry budgets. */

import { saveCheckpoint } from "./checkpoint.ts"
import type { DeveloperFailure, TaskCheckpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import { parseDeveloperReport } from "./developerReport.ts"
import { errorMessage } from "./errorMessage.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { developerFailurePacket } from "./prompts.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { amendTaskPlan } from "./taskAmendment.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import { failTask } from "./taskFailure.ts"
import {
  consultationAvailable,
  consultFailedDeveloper,
  recordConsultation,
  retryAfterConsultation,
} from "./taskFailureConsult.ts"
import {
  failureHistoryPacket,
  rethrowIfStopping,
  type TaskDriveState,
  taskProgress,
  taskTurnOptions,
  terminalTaskProgress,
} from "./taskRunState.ts"
import { announceTaskStep } from "./taskStages.ts"
import {
  enterTaskStage,
  implementationRole,
  implementationWork,
  type WorkerReroute,
} from "./taskWorker.ts"

/**
 * Correction passes a takeover architect gets after any failed attempt, whether
 * an invalid or failed report, a failed or provider-refused session, a gate failure,
 * timeout or repeat, or a review rejection or failed review delivery, persisted
 * as `architectCorrections`; exhausting this budget fails the task.
 */
const MAX_TAKEOVER_CORRECTIONS = 2

/** Failure-history placeholder for a worker that left no implementation report. */
const NO_IMPLEMENTATION_REPLY = "No implementation reply was available."

/**
 * Send a failed implementation turn to its classified escalation or retry path. An escalation of
 * a developer's own failure is first put to the architect for one consultation, unless the caller
 * names a turn no consultation can judge (a conflict resolution's, whose merge is already abandoned).
 */
function rerouteTask(
  state: TaskDriveState,
  reroute: WorkerReroute,
  { consult = true }: { consult?: boolean } = {},
): Promise<TaskProgress> {
  if (reroute.route === "escalate") {
    return escalateTaskBlocker(state, "develop", reroute.evidence, {
      ...reroute,
      consult: consult && !reroute.stalled,
    })
  }
  return retryTaskImplementation(state, "develop", reroute.evidence)
}

/** Append one failed implementation attempt, with its report and host evidence, to the task's durable history. */
function recordDeveloperFailure(
  tstate: TaskCheckpoint,
  stage: DeveloperFailure["stage"],
  evidence: string,
): void {
  const failures = tstate.developerFailures ?? []
  failures.push({
    stage,
    report: tstate.implementation?.report || NO_IMPLEMENTATION_REPLY,
    evidence,
  })
  tstate.developerFailures = failures
}

/**
 * A developer's failure reaches one architect consultation first when `consult` names it a failure
 * the developer itself reported or suffered: a viable path buys a fresh developer retry, and only
 * "no developer path", or a consultation that delivered no verdict or has no budget left, hands the
 * task to one editable architect owner. That architect's own plan blocker escalates to a plan
 * amendment, as does its standing by work the review rejected, any other stalled turn fails the
 * task, and any other blocker spends its correction budget.
 */
async function escalateTaskBlocker(
  state: TaskDriveState,
  stage: DeveloperFailure["stage"],
  evidence: string,
  {
    planBlocker,
    stalled,
    disputed,
    consult,
  }: Pick<WorkerReroute, "planBlocker" | "stalled" | "disputed"> & { consult?: boolean } = {},
): Promise<TaskProgress> {
  const { context } = state
  const { deps, task, tstate } = context
  recordDeveloperFailure(tstate, stage, evidence)
  if (implementationRole(context) === "architect") {
    if (planBlocker || disputed) {
      return amendTaskPlan(state, evidence)
    }
    if (stalled) {
      return failStalledTask(state, evidence)
    }
    return retryArchitect(state, stage, evidence)
  }
  if (consult && consultationAvailable(context)) {
    await announceTaskStep(
      deps,
      task.id,
      "consulting the architect read-only before retrying the developer",
      "consult",
    )
    const consultation = await consultFailedDeveloper(state)
    if (consultation.kind === "viable") {
      return retryAfterConsultation(state, consultation.direction)
    }
    if (consultation.kind === "blocked") {
      recordConsultation(tstate, `No developer path: ${consultation.reason}`)
    }
  }
  tstate.architectTakenOver = true
  state.accepted = false
  state.acceptedHead = undefined
  await enterTaskStage(state, "architect")
  return taskProgress(
    state,
    `Architect resolution required: diagnose the blocker and implement a solution within the approved contract; do not amend requirements, waive gates, change pinned models or approve your own work.\n${failureHistoryPacket(tstate)}`,
  )
}

/**
 * Append the failed implementer's diagnosis to its report.
 * @returns Whether that diagnosis names the approved plan contract as the blocker.
 */
async function collectFailureDiagnosis(
  context: TaskRunContext,
  evidence: string,
): Promise<boolean> {
  const { developerSessionId, deps, task, tstate } = context
  if (!(developerSessionId && tstate.implementation)) {
    return false
  }
  let planBlocker = false
  let diagnosis: string
  try {
    await announceTaskStep(
      deps,
      task.id,
      "asking the developer for a failure diagnosis",
      "diagnose",
    )
    const reply = await promptAndExtract(
      deps.api,
      developerSessionId,
      developerFailurePacket(evidence),
      taskTurnOptions(deps, implementationRole(context), "Failure diagnosis"),
    )
    const report = parseDeveloperReport(reply)
    planBlocker = report?.status === "FAILED" && report.blocker === "plan"
    if (report?.status === "FAILED") {
      diagnosis = reply
    } else {
      diagnosis = `Invalid failure diagnosis (expected FAILED):\n${reply}`
    }
  } catch (error) {
    await rethrowIfStopping(deps, error)
    diagnosis = `Failure diagnosis unavailable: ${errorMessage(error)}`
  }
  tstate.implementation.report += `\n\nFailure diagnosis:\n${diagnosis}`
  return planBlocker
}

/** Fail the task instead of starting an architect that would see nothing new. */
async function failStalledTask(state: TaskDriveState, evidence: string): Promise<TaskProgress> {
  const { context } = state
  const { deps, tstate, checkpoint } = context
  await saveCheckpoint(deps.root, checkpoint)
  return terminalTaskProgress(
    await failTask(
      context,
      `No further architect was started: ${evidence}\n${failureHistoryPacket(tstate)}`,
    ),
  )
}

/** Return the task to its architect: a review rejection to the live session it is addressed to, anything else to a fresh one. */
function returnToArchitect(state: TaskDriveState): Promise<void> {
  return enterTaskStage(state, "architect", { keepSession: state.reviewCorrection !== undefined })
}

/** Retire the failed worker, persist its complete diagnostics, and enforce a shared task retry budget. */
async function retryTaskImplementation(
  state: TaskDriveState,
  stage: DeveloperFailure["stage"],
  evidence: string,
): Promise<TaskProgress> {
  const { context } = state
  const { deps, tstate } = context
  if (
    stage !== "develop" &&
    state.reviewCorrection === undefined &&
    (await collectFailureDiagnosis(context, evidence))
  ) {
    // A diagnosed plan blocker reaches the architect, and the architect's reaches an amendment.
    return escalateTaskBlocker(state, stage, `Plan contract blocker at ${stage}:\n${evidence}`, {
      planBlocker: true,
      consult: true,
    })
  }
  recordDeveloperFailure(tstate, stage, evidence)
  if (implementationRole(context) === "architect") {
    return retryArchitect(state, stage, evidence)
  }
  tstate.developerFailureCount = (tstate.developerFailureCount ?? 0) + 1
  tstate.architectTakenOver = developerBudgetExhausted(context)
  let decision: string
  if (tstate.architectTakenOver) {
    decision =
      "Developer retry budget exhausted; the architect implements this task itself with the entire failure history."
  } else {
    decision = `Fresh developer retry ${tstate.developerFailureCount}/${deps.config.developerRetries} with the entire failure history.`
  }
  deps.log(`task ${context.task.id}: ${decision}`)
  let choice5: "develop" | "architect"
  if (tstate.architectTakenOver) {
    choice5 = "architect"
  } else {
    choice5 = "develop"
  }
  await enterTaskStage(state, choice5)
  return taskProgress(state, `${decision}\n${failureHistoryPacket(tstate)}`)
}

function developerBudgetExhausted(context: TaskRunContext): boolean {
  const { tstate, deps } = context
  return (tstate.developerFailureCount ?? 0) > deps.config.developerRetries
}

/**
 * Return an architect's already recorded failed attempt to the architect: an
 * assigned architect spends the shared retry budget, a takeover its correction
 * passes; an exhausted budget, or gates failing on a turn that changed nothing, fails the task.
 */
async function retryArchitect(
  state: TaskDriveState,
  stage: DeveloperFailure["stage"],
  evidence: string,
): Promise<TaskProgress> {
  const { context } = state
  const { deps, tstate, checkpoint } = context
  state.accepted = false
  state.acceptedHead = undefined
  if (
    stage === "gate" &&
    (await implementationWork(context)) === tstate.implementation?.workAtStart
  ) {
    return failStalledTask(
      state,
      `The architect's turn changed nothing and the gates still fail:\n${evidence}`,
    )
  }
  if (context.task.role === "architect") {
    return retryAssignedArchitect(state, evidence)
  }
  if ((tstate.architectCorrections ?? 0) < MAX_TAKEOVER_CORRECTIONS) {
    tstate.architectCorrections = (tstate.architectCorrections ?? 0) + 1
    await returnToArchitect(state)
    return taskProgress(
      state,
      `Architect takeover correction ${tstate.architectCorrections}/${MAX_TAKEOVER_CORRECTIONS} after the ${stage} failure; retain architect implementation ownership.\n${failureHistoryPacket(tstate)}`,
    )
  }
  await saveCheckpoint(deps.root, checkpoint)
  return terminalTaskProgress(
    await failTask(
      context,
      `Architect takeover failed at ${stage}: ${openClasses(tstate)}\n${evidence}\n${failureHistoryPacket(tstate)}`,
    ),
  )
}

/**
 * The defect classes the task's review has not closed, named first in the failure so the one-line
 * cause the repair reads names them rather than the checklist's preamble.
 */
function openClasses(tstate: TaskCheckpoint): string {
  const titles = (tstate.reviewLedger ?? []).map((finding) => finding.title)
  if (titles.length === 0) {
    return "no defect class is recorded"
  }
  return `${countOf(titles.length, "defect class")} still open: ${titles.join("; ")}`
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
  await returnToArchitect(state)
  return taskProgress(
    state,
    `Assigned architect correction ${tstate.developerFailureCount}/${deps.config.developerRetries}; retain architect implementation ownership.\n${failureHistoryPacket(tstate)}`,
  )
}

export {
  collectFailureDiagnosis,
  escalateTaskBlocker,
  MAX_TAKEOVER_CORRECTIONS,
  rerouteTask,
  retryTaskImplementation,
}
