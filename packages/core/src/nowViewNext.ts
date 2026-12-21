/**
 * The next step a run that needs a person has, as the one sentence of its block: what to do about
 * the cause its card quotes. Each state of such a run says what happens next and what a person may do.
 */
import { isAutomaticRepairStopReason } from "./checkpointStop.ts"
import { REPAIR_COMMAND_NAME } from "./commandText.ts"
import { runRefusal } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { refusalReason } from "./errorMessage.ts"
import { NOW_CAUSE_CHARACTERS, NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import type { TaskFact, TaskScope } from "./nowViewTasks.ts"
import { oneLine } from "./nowViewText.ts"
import { isUnloadStopCause } from "./pluginResumeState.ts"
import { dependenciesDone } from "./taskGraph.ts"
import { canOfferTaskRetry, retryBudget, retryRepairStep } from "./taskRetryHistory.ts"

/** The sentences of a run that needs a person, by what is known of how it ended. */
const UNVERIFIED_STEP = "Stop it if another process still runs it; the cause names its lock."
const UNLOADED_STEP = "It resumes by itself when the host starts; or resume it now."
const CLOSED_STEP = "The request was closed unmerged. Resume it to deliver it as a new request."
const FAILED_STEP = "Resume it, or retry the failed task."
const STOPPED_STEP = "Do what the cause says, then resume it."
const INTERRUPTED_STEP = "Resume it to continue."

/** Whether `plan` failed or was stopped because the automatic repair spent its limit and left it for a person. */
function repairGaveUp(plan: DashboardPlan): boolean {
  if (plan.automaticRepairStop) {
    return true
  }
  const reason = plan.checkpoint?.stopReason
  return (
    (plan.execution === "failed" || plan.execution === "stopped") &&
    reason !== undefined &&
    isAutomaticRepairStopReason(reason)
  )
}

/**
 * The sentence of a run the automatic repair gave up on: the two ways on. The repair is named as the
 * person types it, by the plan's slug, since a repair request binds a plan only by its slug or its
 * path, never by a bare number.
 */
function gaveUpStep(plan: string): string {
  return `Automatic repair gave up. Resume it, or type /${REPAIR_COMMAND_NAME} ${plan} and what to change.`
}

/** The sentence of a run that ended in no special way, by its state. */
function defaultStep({ plan, failed }: TaskScope): string {
  if (plan.execution === "interrupted") {
    return INTERRUPTED_STEP
  }
  if (plan.execution === "failed" && failed.some(({ task }) => canOfferTaskRetry(plan, task))) {
    return FAILED_STEP
  }
  return STOPPED_STEP
}

function failedRetryNote({ plan }: TaskScope, { task }: TaskFact): string | undefined {
  const budget = retryBudget(plan.checkpoint, task)
  if (budget.kind === "check-dependencies") {
    return "Retry checks whether a landed prerequisite changes the task's inputs."
  }
  if (budget.kind === "exhausted") {
    return oneLine(
      `${refusalReason(budget.refusal)}. ${retryRepairStep(plan.slug)}`,
      NOW_CAUSE_CHARACTERS,
    )
  }
  return undefined
}

/** Resume cannot make progress when spent retries block every dependency-ready task. */
function blockedByExhaustedRetries({ plan, facts, failed }: TaskScope): boolean {
  if (!failed.some(({ task }) => retryBudget(plan.checkpoint, task).kind === "exhausted")) {
    return false
  }
  const statuses = new Map(plan.tasks.map(({ id, status }) => [id, status]))
  return !facts.some(
    ({ task }) =>
      task.status !== "done" &&
      dependenciesDone(task, statuses) &&
      (task.status !== "failed" || retryBudget(plan.checkpoint, task).kind !== "exhausted"),
  )
}

/** What to do next with `plan`'s run, which waits for a person: the first of these that applies. */
function needsNextStep(scope: TaskScope): string {
  const { plan } = scope
  const refusal = runRefusal(plan)
  if (plan.execution === "lock unverified") {
    return UNVERIFIED_STEP
  }
  if (refusal !== undefined) {
    return oneLine(refusal.message, NOW_NOTE_CHARACTERS)
  }
  if (plan.automaticRepairStop && plan.execution === "not started") {
    return `Automatic repair stopped before admission. Start the plan, or type /${REPAIR_COMMAND_NAME} ${plan.slug} and what to change.`
  }
  if (!plan.automaticRepairStop && isUnloadStopCause(plan.checkpoint?.stopReason)) {
    return UNLOADED_STEP
  }
  if (plan.checkpoint?.delivery?.closed === true) {
    return CLOSED_STEP
  }
  if (blockedByExhaustedRetries(scope)) {
    return oneLine(
      `Spent task retry budgets block further progress. ${retryRepairStep(plan.slug)}`,
      NOW_NOTE_CHARACTERS,
    )
  }
  if (repairGaveUp(plan)) {
    return oneLine(gaveUpStep(plan.slug), NOW_NOTE_CHARACTERS)
  }
  return defaultStep(scope)
}

export { blockedByExhaustedRetries, failedRetryNote, needsNextStep, repairGaveUp }
