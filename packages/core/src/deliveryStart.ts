/**
 * What a start does with a delivered plan before any admission. The request of a run in review is
 * looked at once. A stopped run whose request merged meanwhile is saved in review again first, so
 * the merge lands the plan instead of a resume delivering it a second time; one whose request was
 * closed meanwhile is stopped on that close the first time it is seen, so no start replaces a
 * closed request before anyone was told of the close; and once the record says the close was seen,
 * only a person's start goes on to the run that replaces it, never a mode's.
 */
import { loadCheckpoint, saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { sameRequest } from "./deliveryRecord.ts"
import { closeRequestRun, followDelivery, withRequestRead } from "./deliverySettle.ts"
import {
  closeSeen,
  feedbackLeft,
  feedbackLeftForPerson,
  leftForPerson,
  type ReviewCheckpoint,
  requestName,
  underPlanLock,
} from "./deliverySettlement.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { noop } from "./noop.ts"
import { implementInvocation } from "./permissions.ts"
import { type DeliveryService, deliveryResumeRefusal } from "./services.ts"

/**
 * Whether `saved` is a stopped run that was delivered without an already-gated round answer: a
 * gated unpushed answer is left to the round's resume, while un-gated or round-less stopped
 * deliveries check the forge for merges or closes first.
 */
function isStoppedDelivery(saved: Checkpoint | undefined): saved is ReviewCheckpoint {
  return (
    saved?.phase === "stopped" &&
    saved.delivery !== undefined &&
    saved.delivery.round?.gated !== true
  )
}

/**
 * Save the stopped run of `stopped`'s plan in review again, under its run lock and on the checkpoint
 * read there, which must still be a stopped delivery of the same request; a run that changed
 * meanwhile, a run whose lock is held and a stop requested before the save are left as they are.
 * The request merged, so the record no longer says it was closed without a merge. Resolves with the
 * checkpoint as it is saved now.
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
      if (!(isStoppedDelivery(current) && sameRequest(current.delivery, stopped.delivery))) {
        return current
      }
      if (deps.signal?.aborted) {
        return current
      }
      current.phase = "review"
      current.stopReason = undefined
      current.delivery.closed = false
      current.delivery.round = undefined
      current.delivery.feedbackStopped = undefined
      await saveCheckpoint(root, current)
      log(
        `${plan.slug}: the ${requestName(stopped.delivery)} was merged while the run was stopped; the run rests in review again, so the merge lands the plan`,
      )
      return current
    },
  )
}

/**
 * Stop the stopped run of `stopped`'s plan on its closed request, under its run lock and on the
 * checkpoint read there, which must still be a stopped delivery of the same request whose record
 * does not say the close was seen. Resolves with the stop's report, or undefined when the run
 * changed meanwhile, its lock is held or a stop was requested: the start then goes on as it would
 * have, and the delivery itself refuses to replace a closed request nobody was told of.
 * @throws {Error} A lock acquisition failure other than a held lock, and a failed save.
 */
function stopOnClosedRequest(
  deps: FactoryDeps,
  stopped: ReviewCheckpoint,
): Promise<string | undefined> {
  return underPlanLock(deps, noop, async (): Promise<string | undefined> => {
    const current = await loadCheckpoint(deps.root, deps.plan.slug)
    if (
      !(isStoppedDelivery(current) && sameRequest(current.delivery, stopped.delivery)) ||
      current.delivery.closed === true ||
      deps.signal?.aborted
    ) {
      return undefined
    }
    return closeRequestRun(deps, current)
  })
}

/** What a start goes on with after the look at a stopped delivery's request. */
interface StoppedDeliveryAnswer {
  /** The run as it is saved now. */
  readonly saved: Checkpoint | undefined
  /** The report that answers the start without a run, when the look stopped the run on a close. */
  readonly report?: string
  /** Reused delivery service when the look restored the run to review, avoiding a second credential fetch. */
  readonly service?: DeliveryService
}

/**
 * Look at the request a stopped run (`saved`) was delivered as, and settle what changed while the
 * run was stopped. A request merged meanwhile: a person finished and merged it by hand, so its merge
 * decides the plan now, and the run is saved in review again instead of a resume delivering it a
 * second time. A request closed meanwhile, which the record does not yet say was seen: the run is
 * stopped on that close and the start is answered with it, whoever started it, so nobody gets a
 * second request they were not told about; once the record says so, a start is the ordinary resume
 * that delivers the plan as a new request. Any other answer of the look, and a look that cannot be
 * taken, leave the run stopped for an ordinary resume, whose delivery meets the same forge and
 * stops there, before any push, on a merged request and on a close not yet seen.
 */
async function settleStoppedDelivery(
  deps: FactoryDeps,
  saved: Checkpoint | undefined,
): Promise<StoppedDeliveryAnswer> {
  if (!isStoppedDelivery(saved)) {
    return { saved }
  }
  const stopped = saved
  const found = await withRequestRead<
    { readonly state: "open" | "merged" | "closed"; readonly service: DeliveryService } | undefined
  >(deps, stopped, {
    act: (service, request) => Promise.resolve({ state: request.state, service }),
    report: () => undefined,
  })
  if (found?.state === "merged") {
    return { saved: await restStoppedRunInReview(deps, stopped), service: found.service }
  }
  if (found?.state === "closed" && stopped.delivery.closed !== true) {
    return { saved, report: await stopOnClosedRequest(deps, stopped) }
  }
  return { saved }
}

/** The answer of a look that found changes requested and was asked to start no round for them. */
function roundNotStarted(deps: FactoryDeps, checkpoint: ReviewCheckpoint): string {
  const { slug } = deps.plan
  return `nothing to run: plan ${slug} is in review; changes are requested on the ${requestName(checkpoint.delivery)}, and this look starts no feedback round for them: ${implementInvocation(deps.toolCalling, slug)} runs it`
}

/** How one start of a delivered plan differs from a person's `/makina-implement <plan>`. */
interface DeliveredStart {
  /** The look alone is asked for: requested changes are reported and no feedback round starts. */
  readonly withoutRound?: boolean | undefined
  /** A mode starts the plan, auto mode or the watch, and no person who named it. */
  readonly byMode?: boolean | undefined
}

/**
 * The answer of a mode's start (`start.byMode`) of a run whose record (`saved`) says its request's
 * close was seen, or undefined: a resume of that run delivers the plan as a second request, which
 * only a person who names the plan asks for.
 */
function leftByMode(
  deps: FactoryDeps,
  start: DeliveredStart,
  saved: Checkpoint | undefined,
): string | undefined {
  const delivery = saved?.delivery
  if (start.byMode !== true) {
    return undefined
  }
  if (closeSeen(delivery)) {
    return leftForPerson(deps.plan.slug, delivery)
  }
  if (feedbackLeft(delivery)) {
    return feedbackLeftForPerson(deps.plan.slug, delivery)
  }
  return undefined
}

/**
 * Answer the start of a delivered plan before any admission. Resolves with the report that answers
 * the start without a run, or undefined when a run is to be admitted: the plan was never delivered,
 * its run is stopped and its request neither merged nor was closed unseen (an ordinary resume), or
 * a trusted reviewer asked for changes, which a feedback round answers. `start.withoutRound` asks
 * for the look alone: requested changes are then reported and no round starts. `start.byMode` says
 * a mode starts the plan: a run whose record says its request's close was seen is then answered as
 * left for a person, on the record read here and on the one read again once the look is over, so a
 * mode that chose the plan before another start recorded the close resumes nothing either.
 */
async function modeStoppedAnswer(
  deps: FactoryDeps,
  start: DeliveredStart,
  lookAtFeedbackStop: boolean,
): Promise<string | undefined> {
  if (start.byMode !== true) {
    return undefined
  }
  const current = await loadCheckpoint(deps.root, deps.plan.slug)
  const after = leftByMode(deps, start, current)
  if (after !== undefined) {
    return after
  }
  if (lookAtFeedbackStop && current?.delivery !== undefined) {
    return feedbackLeftForPerson(deps.plan.slug, current.delivery)
  }
  return undefined
}

async function answerDeliveredPlan(
  deps: FactoryDeps,
  start: DeliveredStart = {},
): Promise<string | undefined> {
  const loaded = await loadCheckpoint(deps.root, deps.plan.slug)
  const lookAtFeedbackStop =
    start.withoutRound === true &&
    loaded?.delivery?.feedbackStopped === true &&
    loaded.delivery.round?.gated !== true
  if (!lookAtFeedbackStop) {
    const left = leftByMode(deps, start, loaded)
    if (left !== undefined) {
      return left
    }
  }
  if (loaded?.phase === "stopped" && loaded.delivery !== undefined) {
    const refusal = await deliveryResumeRefusal(deps, loaded.delivery)
    if (refusal !== undefined) {
      return refusal
    }
  }
  const { saved, report, service } = await settleStoppedDelivery(deps, loaded)
  if (report !== undefined) {
    return report
  }
  if (saved?.phase !== "review" || saved.delivery === undefined) {
    return modeStoppedAnswer(deps, start, lookAtFeedbackStop)
  }
  const checkpoint: ReviewCheckpoint = { ...saved, delivery: saved.delivery }
  const following = await followDelivery(deps, checkpoint, service)
  if (following.kind === "report") {
    return following.report
  }
  if (start.withoutRound === true) {
    return roundNotStarted(deps, checkpoint)
  }
  return undefined
}

export type { DeliveredStart }
export { answerDeliveredPlan, restStoppedRunInReview }
