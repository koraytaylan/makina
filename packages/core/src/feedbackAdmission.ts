/**
 * Admission of a feedback round: the run of a delivered plan whose request a trusted reviewer asked
 * to change, or of a round a stop or crash interrupted. Its tree is complete, so it is admitted on
 * the checks that still say something about it.
 */
import type { Checkpoint } from "./checkpointTypes.ts"
import { inFlightRefusal } from "./deliveryInFlight.ts"
import {
  busyRefusal,
  type RoleModelResolution,
  resolveRoleDependencies,
  unrepairable,
} from "./factoryAdmission.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { repositoryRefusal } from "./feasibilityAdmission.ts"
import { parentAbortCause } from "./runControl.ts"
import { roleMilestone } from "./sessionActivity.ts"

/**
 * Whether a run started on `saved` is a feedback round: its plan rests in review, or a round's
 * record says one is under way that a stop or a crash interrupted.
 */
function isFeedbackRun(saved: Checkpoint | undefined): boolean {
  if (saved?.delivery === undefined) {
    return false
  }
  return (
    saved.phase === "review" ||
    saved.delivery.round !== undefined ||
    saved.delivery.feedbackStopped === true
  )
}

/**
 * Admit a feedback round under the run lock. The repository checks, the one plan in flight and
 * every role model are judged as for a resume. The checks of tasks still to run are skipped,
 * because every task has landed and none runs again: the junior-task bounds, the "nothing to run"
 * rule of a completed plan, and the readiness proof (the preflight and the execution witnesses of
 * pending tasks). The round's own correction is judged by an independent review and the final plan
 * gates on the corrected tree, which is the proof a delivered tree gets.
 * @throws {Error} When the main chat has no selected model or an inherited model is unavailable.
 */
async function feedbackAdmission(
  deps: FactoryDeps,
  signal: AbortSignal,
): Promise<RoleModelResolution> {
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Makina feedback round: checking plan ${deps.plan.slug} and the repository before admission; the delivered tree is complete, so no readiness proof runs.`,
    { stage: "admission" },
  )
  const repository = await repositoryRefusal(deps.root, deps.plan, deps.config)
  if (repository !== undefined) {
    return unrepairable(repository)
  }
  const inFlight = await inFlightRefusal(deps.root, deps.plan.slug, deps.config)
  if (inFlight !== undefined) {
    return busyRefusal(inFlight)
  }
  const resolution = await resolveRoleDependencies(deps)
  if (signal.aborted) {
    return unrepairable(`stopped safely before admission: ${parentAbortCause(signal.reason)}`)
  }
  return resolution
}

export { feedbackAdmission, isFeedbackRun }
