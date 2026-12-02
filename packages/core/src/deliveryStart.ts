/**
 * What a start does with a delivered plan before any admission. The request of a run in review is
 * looked at once. A stopped run whose request merged meanwhile is saved in review again first, so
 * the merge lands the plan instead of a resume delivering it a second time.
 */
import { loadCheckpoint, saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { followDelivery, withRequestLook } from "./deliverySettle.ts"
import { type ReviewCheckpoint, requestName, underPlanLock } from "./deliverySettlement.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { implementInvocation } from "./permissions.ts"

/**
 * Whether `saved` is a stopped run that was delivered and keeps no feedback round: the run a merge
 * of its request settles. A stopped run that keeps a round holds an answer on the plan branch that
 * was never pushed, which a landing would remove with the branch, so the round's own resume has it.
 */
function isStoppedDelivery(saved: Checkpoint | undefined): saved is ReviewCheckpoint {
  return (
    saved?.phase === "stopped" && saved.delivery !== undefined && saved.delivery.round === undefined
  )
}

/**
 * Save the stopped run of `stopped`'s plan in review again, under its run lock and on the checkpoint
 * read there, which must still be a stopped delivery of the same request; a run that changed
 * meanwhile, a run whose lock is held and a stop requested before the save are left as they are.
 * Resolves with the checkpoint as it is saved now.
 * @throws {Error} A lock acquisition failure other than a held lock, and a failed save.
 */
function restStoppedRunInReview(
  deps: FactoryDeps,
  stopped: ReviewCheckpoint,
): Promise<Checkpoint | undefined> {
  const { root, plan, log } = deps
  return underPlanLock<Checkpoint | undefined>(
    deps,
    () => stopped,
    async () => {
      const current = await loadCheckpoint(root, plan.slug)
      if (!isStoppedDelivery(current) || current.delivery.number !== stopped.delivery.number) {
        return current
      }
      if (deps.signal?.aborted) {
        return current
      }
      current.phase = "review"
      current.stopReason = undefined
      await saveCheckpoint(root, current)
      log(
        `${plan.slug}: the ${requestName(stopped.delivery)} was merged while the run was stopped; the run rests in review again, so the merge lands the plan`,
      )
      return current
    },
  )
}

/**
 * `saved`, or the run saved in review again when it is stopped and the request it was delivered as
 * merged meanwhile: a person finished and merged the request by hand, so its merge decides the plan
 * now, and a resume would push the plan branch and open a second request. Any other answer of the
 * look, and a look that cannot be taken, leave the run stopped for an ordinary resume, which meets
 * the same forge where its delivery needs it.
 */
async function reviewAgainWhenMerged(
  deps: FactoryDeps,
  saved: Checkpoint | undefined,
): Promise<Checkpoint | undefined> {
  if (!isStoppedDelivery(saved)) {
    return saved
  }
  const stopped = saved
  const merged = await withRequestLook(
    deps,
    stopped,
    (_service, look) => Promise.resolve(look.kind === "merged"),
    () => false,
  )
  if (!merged) {
    return saved
  }
  return restStoppedRunInReview(deps, stopped)
}

/** The answer of a look that found changes requested and was asked to start no round for them. */
function roundNotStarted(deps: FactoryDeps, checkpoint: ReviewCheckpoint): string {
  const { slug } = deps.plan
  return `nothing to run: plan ${slug} is in review; changes are requested on the ${requestName(checkpoint.delivery)}, and this look starts no feedback round for them: ${implementInvocation(deps.toolCalling, slug)} runs it`
}

/**
 * Answer the start of a delivered plan before any admission. Resolves with the report that answers
 * the start without a run, or undefined when a run is to be admitted: the plan was never delivered,
 * its run is stopped and its request did not merge (an ordinary resume), or a trusted reviewer asked
 * for changes, which a feedback round answers. `withoutRound` asks for the look alone: requested
 * changes are then reported and no round starts.
 */
async function answerDeliveredPlan(
  deps: FactoryDeps,
  withoutRound = false,
): Promise<string | undefined> {
  const saved = await reviewAgainWhenMerged(deps, await loadCheckpoint(deps.root, deps.plan.slug))
  if (saved?.phase !== "review" || saved.delivery === undefined) {
    return undefined
  }
  const checkpoint: ReviewCheckpoint = { ...saved, delivery: saved.delivery }
  const following = await followDelivery(deps, checkpoint)
  if (following.kind === "report") {
    return following.report
  }
  if (withoutRound) {
    return roundNotStarted(deps, checkpoint)
  }
  return undefined
}

export { answerDeliveredPlan, restStoppedRunInReview }
