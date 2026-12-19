/**
 * Request delivery of a finished plan: in place of the local landing, the accepted completion
 * commit is pushed to the remote as the plan branch, a pull or merge request is found or opened
 * for it, and the run rests in `review` until the request is merged.
 */

import { saveCheckpoint } from "./checkpoint.ts"
import { releaseDeliveredCheckout } from "./deliveryCheckout.ts"
import { DeliveryFaultError } from "./deliveryFaultError.ts"
import { deliveryStep, type FaultScene } from "./deliveryFaults.ts"
import { type DeliveryRecord, sameRequest } from "./deliveryRecord.ts"
import {
  type DeliveredRequest,
  existingRequest,
  FAULT_STOP,
  findOrOpenRequest,
  recordedRequest,
  requestDraft,
  requestItem,
  type Unpublished,
  unpublished,
} from "./deliveryRequest.ts"
import { type ActivityInput, publishProgress } from "./factoryActivity.ts"
import { assertAcceptedPlanHead, assertLandingBase } from "./factoryLanding.ts"
import { stoppedReport } from "./factoryReport.ts"
import { runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, FactoryExecutionState, IntegrationAcceptance } from "./factoryTypes.ts"
import { gitOk, shortOid } from "./git.ts"
import { fetchRemoteCommit, pushCommit } from "./gitRemote.ts"
import { BRANCH_REF_PREFIX } from "./gitRepository.ts"
import { planDeliveredText, type RunTracker } from "./planFollowers.ts"
import { runTimingNote } from "./runTiming.ts"
import { type DeliveryService, deliveryService } from "./services.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"
import type { DeliverySettings } from "./types.ts"
import { verificationScope } from "./verificationScope.ts"

/** The first word of a delivered run's report: a success that is not a landing. */
const DELIVERED_REPORT_PREFIX = "delivered: "

/** What a delivery published: the service it used, the request, and the base commits it carried. */
interface PublishedDelivery {
  readonly service: DeliveryService
  readonly delivered: DeliveredRequest
  /** Commits of the run's base that the remote's base branch lacked, which the request carries. */
  readonly carried: number
  /** The remote's name in the settings. */
  readonly remote: string
}

/** The delivery settings of a run; only a run whose settings name request delivery delivers. */
function deliverySettings(deps: FactoryDeps): DeliverySettings {
  const { delivery } = deps.config
  if (delivery === undefined) {
    throw new Error('refused: factory.toml sets no [delivery] with kind = "pull_request"')
  }
  return delivery
}

/** The delivery's progress for both hosts' run views: one step, open or done. */
function deliveryActivity(startedAt: number, completed: number): ActivityInput {
  return { stage: "delivering", label: "delivering plan", completed, total: 1, startedAt }
}

/** Posts one delivery step to the invoking conversation before the step runs. */
function announceDelivery(deps: FactoryDeps, text: string): Promise<void> {
  return roleMilestone(deps.api, deps.invokingSessionID, text, { stage: "delivering" })
}

/**
 * The fault of a push whose target is the base branch, whatever the branch names are built from:
 * makina never pushes to the base branch.
 */
function baseBranchTargetFault(branch: string, baseBranch: string): DeliveryFaultError | undefined {
  if (branch !== baseBranch) {
    return undefined
  }
  return new DeliveryFaultError(
    `the plan branch ${branch} is the base branch, and makina never pushes to the base branch; set base_branch in factory.toml to the branch the request should merge into`,
  )
}

/** How many commits of `base` the remote's base branch `remoteBase` does not have. */
async function commitsAhead(root: string, remoteBase: string, base: string): Promise<number> {
  return Number((await gitOk(root, ["rev-list", "--count", `${remoteBase}..${base}`])).trim())
}

/**
 * Steps 3 to 6 of a delivery, each a {@link DeliveryFaultError} when it fails: build the service,
 * fetch the remote base, push the completion commit as the plan branch, and find or open the
 * request. The request the run records is read before anything is fetched or pushed: when it is
 * merged, or closed with no one told yet ({@link unpublished}), the delivery ends there, so a
 * branch the forge removed with its request is never pushed again and no second request is opened.
 */
async function publishPlan(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  { head, gates }: IntegrationAcceptance,
): Promise<PublishedDelivery | Unpublished> {
  const { root, config, plan, signal } = deps
  const { checkpoint, planBranch } = state
  const scene: FaultScene = {
    remote: deliverySettings(deps).remote,
    urls: [],
    baseBranch: config.baseBranch,
    branch: planBranch,
    commit: head,
  }
  const service = await deliveryStep("service", scene, () =>
    deliveryService({ root, config }, checkpoint.delivery),
  )
  const { forge } = service
  const known: FaultScene = {
    ...scene,
    urls: [service.pushUrl, service.fetchUrl],
    forge: { name: forge.name, noun: forge.requestNoun, settings: service.kind },
  }
  const recorded = await deliveryStep("request", known, () =>
    recordedRequest(forge, checkpoint, signal),
  )
  const stopped = unpublished(forge, recorded, checkpoint.delivery)
  if (stopped !== undefined) {
    return stopped
  }
  const carried = await deliveryStep("fetch", known, async () => {
    const baseRef = `${BRANCH_REF_PREFIX}${config.baseBranch}`
    const remoteBase = await fetchRemoteCommit(root, service.fetchUrl, baseRef, signal)
    return commitsAhead(root, remoteBase, checkpoint.base)
  })
  const existing = await existingRequest(forge, recorded, known, signal)
  await deliveryStep("push", known, () =>
    pushCommit(root, { url: service.pushUrl, commit: head, branch: planBranch }, signal),
  )
  const draft = await requestDraft({
    root,
    plan,
    config,
    gates,
    state,
    item: await requestItem(state.tracker, deps.log),
  })
  const delivered = await findOrOpenRequest(forge, existing, draft, { scene: known, signal })
  return { service, delivered, carried, remote: scene.remote }
}

/**
 * The record the checkpoint keeps of the delivered request, which is open; the rounds spent, the
 * feedback cursor and the notes posted stay with the request they belong to, so a new request
 * starts from none.
 */
function deliveryRecordOf(
  published: PublishedDelivery,
  previous: DeliveryRecord | undefined,
  pushed: { branch: string; head: string },
): DeliveryRecord {
  const { request } = published.delivered
  const forge = published.service.kind
  const record: DeliveryRecord = {
    forge,
    destination: published.service.destination,
    number: request.number,
    url: request.url,
    branch: pushed.branch,
    head: pushed.head,
    rounds: 0,
    closed: false,
  }
  if (!sameRequest(previous, record)) {
    return record
  }
  if (previous.feedbackCursor !== undefined) {
    record.feedbackCursor = previous.feedbackCursor
    record.boundary = previous.boundary
  }
  if (previous.answered !== undefined) {
    record.answered = previous.answered
  }
  if (previous.posted !== undefined) {
    record.posted = previous.posted
  }
  record.rounds = previous.rounds
  record.notifiedReviewLimit = previous.notifiedReviewLimit
  return record
}

/** The delivered run's report: the plan, its tasks and gates, the request and what it carries. */
function deliveredReport(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  published: PublishedDelivery,
  { head, gates }: IntegrationAcceptance,
): string {
  const { config, plan } = deps
  const { runnable, skipped, planBranch } = state
  const { request, existed } = published.delivered
  const tasks = runnable.length
  let skippedText = ""
  if (skipped.length > 0) {
    skippedText = `, ${skipped.length} gated task(s) skipped`
  }
  let action = "opened"
  if (existed) {
    action = "updated"
  }
  let carriedText = ""
  if (published.carried > 0) {
    carriedText = `, carrying ${published.carried} commit(s) of ${config.baseBranch} that ${published.remote} does not have yet`
  }
  return `${DELIVERED_REPORT_PREFIX}plan ${plan.slug} — ${tasks}/${tasks} task(s) landed${skippedText}, ${verificationScope(gates).result}, ${published.service.forge.requestNoun} ${request.url} ${action} from ${planBranch} at ${shortOid(head)}${carriedText}; it lands on ${config.baseBranch} when the request is merged`
}

/**
 * Settle a delivery that threw: a {@link DeliveryFaultError} is persisted as the run's stop with
 * its cause and reported as a stopped run, so no automatic repair starts for a network, a
 * permission or a reviewer. `stop` says what the stop leaves and what the next start does, which
 * differs by cause. A stop a person requested, and any other error, propagate to the run's own
 * settlement, which records the person's stop or the failure; the record then says nothing new of
 * its request, so the next delivery stops on a close again. Any other stop that saw the recorded
 * request closed or merged makes the record say what it saw (`stop.closed`).
 */
async function deliveryStopped(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  error: unknown,
  stop = FAULT_STOP,
): Promise<string> {
  if (!(error instanceof DeliveryFaultError) || (await runStopRequested(deps))) {
    throw error
  }
  const { checkpoint, planBranch } = state
  const cause = error.message
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  if (stop.closed !== undefined && checkpoint.delivery !== undefined) {
    checkpoint.delivery.closed = stop.closed
  }
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(`delivery stopped: ${cause}`)
  reportTaskStage(deps, INTEGRATION_CARD, "stopped", { note: "delivery" })
  return stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: stop.situation,
    cause,
    kept: stop.kept,
    planBranch,
  })
}

/**
 * Tell the plan's followers where its request is. A delivery that found its request already open
 * tells nothing, so they are told once; it never throws.
 */
async function tellDelivered(
  deps: FactoryDeps,
  published: PublishedDelivery,
  tracker: RunTracker,
): Promise<void> {
  const { request, existed } = published.delivered
  if (existed) {
    return
  }
  const { config, plan, signal } = deps
  const followers = await tracker.followers()
  const { requestNoun: noun } = published.service.forge
  const { baseBranch } = config
  await followers?.tell(
    planDeliveredText({ slug: plan.slug, noun, url: request.url, baseBranch }),
    signal,
  )
}

/**
 * Deliver exactly the verified completion commit (`integration.head`) as a pull or merge request
 * and save the run in `review` with its delivery record, in one checkpoint save right after the
 * forge confirmed the request. The base checkout and the local plan branch are left as they are:
 * nothing is merged yet. The integration checkout is removed with its build output
 * (`releaseDeliveredCheckout`), since the request may stay open for days and the branch holds the
 * delivered commit; a feedback round attaches a fresh one. Nothing after that save may throw: the
 * request is open, so a later failure is never reported as a failed or stopped run.
 * @throws {Error} The landing's own refusals of a base checkout on another branch or moved from the
 *   run's base, or of a moved plan head, made before any network call, and any error that is not a
 *   delivery fault.
 */
async function deliverCompletedPlan(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  integration: IntegrationAcceptance,
): Promise<string> {
  const { root, plan } = deps
  const { checkpoint, planBranch } = state
  const { head } = integration
  const startedAt = Date.now()
  reportTaskStage(deps, INTEGRATION_CARD, "deliver")
  await publishProgress(deps, deliveryActivity(startedAt, 0))
  const baseTarget = baseBranchTargetFault(planBranch, deps.config.baseBranch)
  if (baseTarget !== undefined) {
    return await deliveryStopped(deps, state, baseTarget)
  }
  await assertLandingBase(deps, checkpoint)
  await assertAcceptedPlanHead(deps, state, head, "deliver the plan")
  await announceDelivery(
    deps,
    `Delivering plan ${plan.slug}: pushing ${planBranch} to the remote ${deliverySettings(deps).remote} and opening its request.`,
  )
  let published: PublishedDelivery | Unpublished
  try {
    published = await publishPlan(deps, state, integration)
  } catch (error) {
    return await deliveryStopped(deps, state, error)
  }
  if ("cause" in published) {
    const fault = new DeliveryFaultError(published.cause)
    return await deliveryStopped(deps, state, fault, published.stop)
  }
  checkpoint.delivery = deliveryRecordOf(published, checkpoint.delivery, {
    branch: planBranch,
    head,
  })
  checkpoint.phase = "review"
  const report = deliveredReport(deps, state, published, integration)
  await saveCheckpoint(root, checkpoint)
  await releaseDeliveredCheckout(deps, { ...checkpoint, delivery: checkpoint.delivery })
  await tellDelivered(deps, published, state.tracker)
  reportTaskStage(deps, INTEGRATION_CARD, "done", { note: "in review" })
  await publishProgress(deps, deliveryActivity(startedAt, 1), "delivered activity")
  await announceDelivery(deps, `Plan ${plan.slug} delivered: ${published.delivered.request.url}.`)
  return report + runTimingNote()
}

export { DELIVERED_REPORT_PREFIX, deliverCompletedPlan }
