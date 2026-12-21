/**
 * What a start does with a delivered plan before any admission. The request of a run in review is
 * looked at once. A stopped push of a gated answer needs a named start to land a merge directly.
 * Other stopped runs whose requests merged meanwhile are saved in review again first, so
 * the merge lands the plan instead of a resume delivering it a second time; one whose request was
 * closed meanwhile is stopped on that close the first time it is seen, so no start replaces a
 * closed request before anyone was told of the close; and once the record says the close was seen,
 * only a person's start goes on to the run that replaces it, never a mode's.
 */
import { loadCheckpoint, saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { landMergedRequest } from "./deliveryMerged.ts"
import { answeringWithLook } from "./deliveryPersonLook.ts"
import { sameRequest } from "./deliveryRecord.ts"
import {
  closeRequestRun,
  type DeliveryReport,
  followDelivery,
  followRequestState,
  withRequestRead,
} from "./deliverySettle.ts"
import {
  closeSeen,
  feedbackLeft,
  feedbackLeftForPerson,
  leftForPerson,
  type ReviewCheckpoint,
  requestName,
  settlingStep,
  underPlanLock,
  underRunLock,
} from "./deliverySettlement.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { noop } from "./noop.ts"
import { type DeliveryService, deliveryResumeRefusal } from "./services.ts"

/**
 * Whether `saved` is a stopped run that was delivered without an already-gated round answer: a
 * gated unpushed answer must never be put back in review or cleared by a close.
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
  const hold = { step: settlingStep("resting"), held: () => stopped }
  return underPlanLock<Checkpoint | undefined>(deps, hold, async () => {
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
  })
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
  const hold = { step: settlingStep("closed"), held: noop }
  return underPlanLock(deps, hold, async (): Promise<string | undefined> => {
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
 * that delivers the plan as a new request. A failed state-only look returns its report so the
 * watch can delay its retry. An ordinary resume checks the forge again before any push.
 */
async function settleStoppedDelivery(
  deps: FactoryDeps,
  saved: Checkpoint | undefined,
  start: DeliveredStart,
): Promise<StoppedDeliveryAnswer | DeliveryReport> {
  if (saved?.phase !== "stopped" || saved.delivery === undefined) {
    return { saved }
  }
  if (
    saved.delivery.round?.gated &&
    saved.delivery.feedbackStopped &&
    !start.withoutRound &&
    !start.byMode &&
    !deps.unattended
  ) {
    return (await checkStoppedPush(deps, { ...saved, delivery: saved.delivery })) ?? { saved }
  }
  const refusal = await deliveryResumeRefusal(deps, saved.delivery)
  if (refusal !== undefined) {
    return { report: refusal, lookFailed: refusal }
  }
  if (!isStoppedDelivery(saved)) {
    return { saved }
  }
  const stopped = saved
  const found = await withRequestRead(deps, stopped, {
    act: (service, request) => Promise.resolve({ state: request.state, service }),
  })
  if ("report" in found) {
    if (start.withoutRound) {
      return found
    }
    return { saved }
  }
  if (found.state === "merged") {
    return { saved: await restStoppedRunInReview(deps, stopped), service: found.service }
  }
  if (found.state === "closed" && stopped.delivery.closed !== true) {
    const report = await stopOnClosedRequest(deps, stopped)
    if (report !== undefined) {
      return { report }
    }
  }
  return { saved }
}

/** How one start of a delivered plan differs from a person's `/makina-implement <plan>`. */
interface DeliveredStart {
  /** Check for a merge or closure without reading feedback or admitting a run. */
  readonly withoutRound?: boolean | undefined
  /** A mode starts the plan, auto mode or the watch, and no person who named it. */
  readonly byMode?: boolean | undefined
}

/** A named restart acknowledges a stopped push. A merge settles directly, without retrying the push. */
function checkStoppedPush(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
): Promise<DeliveryReport | undefined> {
  return withRequestRead<DeliveryReport | undefined>(deps, checkpoint, {
    act: async (service, request) => {
      if (request.state !== "merged") {
        return
      }
      const settlement = { deps, checkpoint, service, request }
      const report = await underRunLock(
        settlement,
        settlingStep("merged"),
        (current) => landMergedRequest(settlement, current),
        "stopped",
      )
      return { report }
    },
  })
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

async function modeStoppedAnswer(
  deps: FactoryDeps,
  start: DeliveredStart,
): Promise<DeliveryReport | undefined> {
  if (!(start.byMode || start.withoutRound)) {
    return undefined
  }
  const current = await loadCheckpoint(deps.root, deps.plan.slug)
  const after = leftByMode(deps, start, current)
  if (after !== undefined) {
    return { report: after }
  }
  if (start.withoutRound) {
    return { report: `nothing to run: plan ${deps.plan.slug} is no longer in review` }
  }
  return undefined
}

/**
 * Answer the start of a delivered plan before any admission. Resolves with the report that answers
 * the start without a run, or undefined when a run is to be admitted: the plan was never delivered,
 * its run is stopped and its request neither merged nor was closed unseen (an ordinary resume), or
 * a trusted reviewer asked for changes, which a feedback round answers. `start.withoutRound` asks
 * only for settlement, even if the plan changed since selection. `start.byMode` says
 * a mode starts the plan: a run whose record says its request's close was seen is then answered as
 * left for a person, on the record read here and on the one read again once the look is over, so a
 * mode that chose the plan before another start recorded the close resumes nothing either.
 */
async function answerDeliveredPlan(
  deps: FactoryDeps,
  start: DeliveredStart = {},
): Promise<DeliveryReport | undefined> {
  const loaded = await loadCheckpoint(deps.root, deps.plan.slug)
  const byMode = start.byMode || deps.unattended
  return answeringWithLook(deps, byMode, loaded, () => answerDelivered(deps, start, loaded))
}

/** {@link answerDeliveredPlan} on the checkpoint `loaded` it read. */
async function answerDelivered(
  deps: FactoryDeps,
  start: DeliveredStart,
  loaded: Checkpoint | undefined,
): Promise<DeliveryReport | undefined> {
  const lookAtFeedbackStop =
    start.withoutRound === true &&
    loaded?.delivery?.feedbackStopped === true &&
    loaded.delivery.round?.gated !== true
  if (!lookAtFeedbackStop) {
    const left = leftByMode(deps, start, loaded)
    if (left !== undefined) {
      return { report: left }
    }
  }
  const stopped = await settleStoppedDelivery(deps, loaded, start)
  if ("report" in stopped) {
    return stopped
  }
  const { saved, service } = stopped
  if (saved?.phase !== "review" || saved.delivery === undefined) {
    return modeStoppedAnswer(deps, start)
  }
  const checkpoint: ReviewCheckpoint = { ...saved, delivery: saved.delivery }
  if (start.withoutRound) {
    return followRequestState(deps, checkpoint, service)
  }
  const following = await followDelivery(deps, checkpoint, service)
  if ("report" in following) {
    return following
  }
  return undefined
}

export type { DeliveredStart }
export { answerDeliveredPlan, restStoppedRunInReview }
