/**
 * The next step a run that needs a person has, as the one sentence of its block: what to do about
 * the cause its card quotes. Each state of such a run says what happens next and what a person may do.
 */
import { isAutomaticRepairStopReason } from "./checkpointStop.ts"
import { REPAIR_COMMAND_NAME } from "./commandText.ts"
import { runRefusal } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import { oneLine } from "./nowViewText.ts"
import { isUnloadStopCause } from "./pluginResumeState.ts"

/** The sentences of a run that needs a person, by what is known of how it ended. */
const UNVERIFIED_STEP = "Stop it if another process still runs it; the cause names its lock."
const UNLOADED_STEP = "It resumes by itself when the host starts; or resume it now."
const CLOSED_STEP = "The request was closed unmerged. Resume it to deliver it as a new request."
const FAILED_STEP = "Resume it, or retry the failed task."
const STOPPED_STEP = "Do what the cause says, then resume it."
const INTERRUPTED_STEP = "Resume it to continue."

/** Whether `plan` failed or was stopped because the automatic repair spent its limit and left it for a person. */
function repairGaveUp(plan: DashboardPlan): boolean {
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
function defaultStep(plan: DashboardPlan): string {
  switch (plan.execution) {
    case "failed":
      return FAILED_STEP
    case "interrupted":
      return INTERRUPTED_STEP
    default:
      return STOPPED_STEP
  }
}

/** What to do next with `plan`'s run, which waits for a person: the first of these that applies. */
function needsNextStep(plan: DashboardPlan): string {
  const refusal = runRefusal(plan)
  if (plan.execution === "lock unverified") {
    return UNVERIFIED_STEP
  }
  if (refusal !== undefined) {
    return oneLine(refusal.message, NOW_NOTE_CHARACTERS)
  }
  if (isUnloadStopCause(plan.checkpoint?.stopReason)) {
    return UNLOADED_STEP
  }
  if (plan.checkpoint?.delivery?.closed === true) {
    return CLOSED_STEP
  }
  if (repairGaveUp(plan)) {
    return oneLine(gaveUpStep(plan.slug), NOW_NOTE_CHARACTERS)
  }
  return defaultStep(plan)
}

export { needsNextStep, repairGaveUp }
