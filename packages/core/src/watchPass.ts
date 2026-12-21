/**
 * One pass of the watch. Each pass reads the settings and the plans fresh, then does the first
 * of these that applies: wait for a run under way it did not start; follow every request in review
 * and, with request delivery, wait while one is still open; run the next plan it has not attempted;
 * take work from the tracker. A failed request lookup waits independently so other work can continue.
 * A plan read failure during admission defers only that plan until the next poll wait.
 */

import { isDeepStrictEqual } from "node:util"
import { awaitUnderwayRun, plansForPass, underwayReason } from "./autoModeUnderway.ts"
import { doublingBackoffMs, MAX_TRACKER_RETRY_MS } from "./backoff.ts"
import { loadCheckpoint } from "./checkpoint.ts"
import { admissionIsLive, selfRepairIsLive } from "./checkpointLock.ts"
import { ACTIVE_RUN_PHASES } from "./checkpointTypes.ts"
import { IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import { compareCodeUnits } from "./compare.ts"
import { loadFactoryConfig } from "./config.ts"
import { loadDashboardPlans, readPlanCheckpoint } from "./dashboard.ts"
import { executionRunsTasks, observeRunState } from "./dashboardRun.ts"
import { type DashboardPlan, RUN_STATE_LABELS } from "./dashboardTypes.ts"
import { inFlightBlocker } from "./deliveryInFlight.ts"
import type { DeliveryRecord } from "./deliveryRecord.ts"
import { settleAll } from "./dispose.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import { printableStart } from "./excerpt.ts"
import { hostEnvironment } from "./hostEnvironment.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { readIntakeRecord } from "./intakeRecord.ts"
import { secretValues, withoutSecrets } from "./journalRedaction.ts"
import {
  type AutoTarget,
  nextTarget,
  plansLeftForPerson,
  runModeTarget,
  settleStopping,
  targetNotice,
} from "./modeRuns.ts"
import type { RunEnding } from "./pluginContract.ts"
import type { ImplementationStart } from "./pluginImplementTool.ts"
import { someWrappedError } from "./selfRepair.ts"
import { findSequentially, forEachSequentially } from "./sequential.ts"
import { type ResolvedTracker, resolveTracker } from "./services.ts"
import { sha256Hex } from "./sha256.ts"
import { currentPlanSelected } from "./sourceFilter.ts"
import { MAX_WATCH_STEP_CHARACTERS } from "./watchActivityRecord.ts"
import { intakePass } from "./watchIntake.ts"
import {
  didLast,
  didSomething,
  doingNow,
  NEXT_PASS,
  type PassStep,
  say,
  sayOnce,
  type WatchSession,
} from "./watchSession.ts"

/** A plan in review: its request's URL, when its checkpoint names it, and its delivery record's state. */
interface PlanInReview {
  readonly slug: string
  readonly url?: string
  /** What a run that answers the request changes: the request, its head, its rounds and its cursor. */
  readonly state: string
  /** Stopped feedback round polled solely to detect external merges or closes on the forge. */
  readonly feedbackStopped?: true
}

/** A wait for the request holding the one place in flight, with its own retry time. */
interface RequestWait {
  readonly kind: "wait"
  readonly reason: string
  readonly keyed: string
  readonly retryAt: number
}

/** A watch cannot continue with a stale restart record. */
class WatchHistoryError extends Error {}

async function recordAttempt(watch: WatchSession, slug: string, state?: string): Promise<void> {
  if (watch.attempted.has(slug) && (state === undefined || watch.rounds.get(slug) === state)) {
    return
  }
  watch.attempted.add(slug)
  if (state !== undefined) {
    watch.rounds.set(slug, state)
  }
  try {
    await watch.saveHistory()
  } catch (error) {
    throw new WatchHistoryError(
      `could not save the watch's attempt of ${slug}: ${errorMessage(error)}`,
      { cause: error },
    )
  }
}

/** The subject of what the watch last said about the request of `slug`. */
function requestSubject(slug: string): string {
  return `request ${slug}`
}

/** The subject of what the watch last said about the feedback round of `slug` it does not start. */
function roundSubject(slug: string): string {
  return `round ${slug}`
}

/** The subject of what the watch last said about the plan `slug` it leaves for a person. */
function leftSubject(slug: string): string {
  return `left ${slug}`
}

/** The subject of the watch's notice that a plan read failed before admission. */
function deferredSubject(slug: string): string {
  return `deferred ${slug}`
}

/** The state of a delivery record as a run that answers its request changes it. */
function deliveryState(delivery: DeliveryRecord | undefined): string {
  return sha256Hex(
    JSON.stringify([
      delivery?.forge,
      delivery?.destination,
      delivery?.number,
      delivery?.url,
      delivery?.head,
      delivery?.rounds,
      delivery?.feedbackCursor,
    ]),
  )
}

/**
 * `work`'s value; its failure is rethrown naming what the watch could not do, so the wait it
 * becomes says so.
 */
async function named<T>(what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw new Error(`could not ${what}: ${errorMessage(error)}`, { cause: error })
  }
}

/**
 * Remember live runs before waiting, even across a reload or when another process owns them.
 * Admission can hold the run lock over an abandoned checkpoint before settling it.
 */
async function readPlans(watch: WatchSession): Promise<DashboardPlan[]> {
  const { root, planPoll, attempted } = watch
  const plans = await named("read the plans", () => loadDashboardPlans(root, "schedule", planPoll))
  const active = plans.filter(
    ({ slug, execution, manualRepair }) =>
      !(manualRepair || attempted.has(slug)) &&
      (executionRunsTasks(execution) || execution === RUN_STATE_LABELS.repairing),
  )
  await forEachSequentially(active, async ({ slug, checkpoint, execution }) => {
    // A stop marker masks which lock is live. A refused start alone is not a run.
    if (checkpoint?.phase === "failed") {
      if (
        execution === RUN_STATE_LABELS.repairing ||
        (execution === RUN_STATE_LABELS.stopping &&
          (await selfRepairIsLive(root, slug, { requireOwner: true })))
      ) {
        await recordAttempt(watch, slug)
      }
    } else if (
      checkpoint !== undefined &&
      executionRunsTasks(execution) &&
      ACTIVE_RUN_PHASES.has(checkpoint.phase) &&
      !(await admissionIsLive(root, slug))
    ) {
      await recordAttempt(watch, slug)
    }
  })
  return plans
}

/** The plans in review among `plans`, oldest plan first. */
function inReview(plans: readonly DashboardPlan[]): PlanInReview[] {
  return plans
    .filter((plan) => plan.execution === RUN_STATE_LABELS.review)
    .sort((left, right) => compareCodeUnits(left.slug, right.slug))
    .map((plan) => ({
      slug: plan.slug,
      url: plan.checkpoint?.delivery?.url,
      state: deliveryState(plan.checkpoint?.delivery),
    }))
}

/** Plans in review plus unclosed feedback-stopped plans so watch settles merges/closes on their PRs. */
function followedRequests(plans: readonly DashboardPlan[]): PlanInReview[] {
  const feedbackStopped = plans
    .filter(
      (plan) =>
        plan.execution === RUN_STATE_LABELS.stopped &&
        plan.checkpoint?.delivery?.feedbackStopped === true &&
        plan.checkpoint.delivery.closed !== true &&
        plan.checkpoint.delivery.round?.gated !== true,
    )
    .sort((left, right) => compareCodeUnits(left.slug, right.slug))
    .map((plan) => ({
      slug: plan.slug,
      url: plan.checkpoint?.delivery?.url,
      state: deliveryState(plan.checkpoint?.delivery),
      feedbackStopped: true as const,
    }))
  return [...inReview(plans), ...feedbackStopped]
}

/** Keep failures only for requests still being followed in the same state. */
function dueRequests(watch: WatchSession, reviews: PlanInReview[]): PlanInReview[] {
  if (watch.requestRetries.size === 0) {
    return reviews
  }
  const current = new Map(reviews.map((plan) => [plan.slug, plan]))
  for (const [slug, retry] of watch.requestRetries) {
    const plan = current.get(slug)
    if (
      slug !== watch.linkedRequest &&
      (plan?.state !== retry.state || plan.feedbackStopped !== retry.feedbackStopped)
    ) {
      watch.requestRetries.delete(slug)
      watch.said.delete(requestSubject(slug))
    }
  }
  const now = Date.now()
  return reviews.filter(({ slug }) => (watch.requestRetries.get(slug)?.at ?? 0) <= now)
}

/** A linked review blocks only admission. Never run its feedback or count its slug in this watch. */
async function followLinkedBlocker(
  watch: WatchSession,
  { root, slug }: { root: string; slug: string },
): Promise<PassStep | RequestWait> {
  const checkpoint = await loadCheckpoint(root, slug)
  if (checkpoint?.phase !== "review" || !checkpoint.delivery) {
    return NEXT_PASS
  }
  const name = `${slug} in ${root}`
  const plan = {
    slug: name,
    url: checkpoint.delivery.url,
    state: deliveryState(checkpoint.delivery),
  }
  const previous = watch.linkedRequest
  if (previous && previous !== name) {
    watch.requestRetries.delete(previous)
    watch.said.delete(requestSubject(previous))
  }
  watch.linkedRequest = name
  const retry = watch.requestRetries.get(name)
  if (retry?.state === plan.state && retry.at > Date.now()) {
    return reviewWait(watch, plan)
  }
  if (retry?.state !== plan.state) {
    watch.requestRetries.delete(name)
  }
  const recheck = await recheckSettings(watch)
  if (recheck !== undefined) {
    return recheck
  }
  doingNow(watch, `looking at the request of ${name}`)
  try {
    const result = await watch.ports.lookLinked(
      root,
      { ...checkpoint, delivery: checkpoint.delivery },
      watch.control.signal,
      watch.config,
    )
    if (result.lookFailed !== undefined) {
      await delayRequest(
        watch,
        plan,
        `${name}: ${refusalReason(result.lookFailed)}`,
        result.retryAt,
      )
    } else if (!watch.control.signal.aborted) {
      watch.requestRetries.delete(name)
      didLast(watch, `looked at the request of ${name}`)
      await sayOnce(watch, requestSubject(name), `${root}: ${result.report}`)
      if ((await loadCheckpoint(root, slug))?.phase !== "review") {
        return NEXT_PASS
      }
    }
  } catch (error) {
    await delayRequest(
      watch,
      plan,
      `could not check ${slug}. Run /${IMPLEMENT_COMMAND_NAME} ${slug} in ${root} to check it there. ${refusalReason(errorMessage(error))}`,
      HttpRequestError.retryTime(error),
    )
  }
  return reviewWait(watch, plan)
}

async function delayRequest(
  watch: WatchSession,
  plan: PlanInReview,
  cause: string,
  retryAt = 0,
): Promise<undefined> {
  if (watch.control.signal.aborted) {
    return
  }
  const failures = (watch.requestRetries.get(plan.slug)?.failures ?? 0) + 1
  const poll = watch.ports.pollMs(watch.config)
  const delay = doublingBackoffMs(poll, failures, Math.max(poll, MAX_TRACKER_RETRY_MS))
  const reason = printableStart(
    withoutSecrets(cause, secretValues(hostEnvironment(), [])),
    MAX_WATCH_STEP_CHARACTERS,
  )
  watch.requestRetries.set(plan.slug, {
    state: plan.state,
    feedbackStopped: plan.feedbackStopped,
    failures,
    at: Math.max(Date.now() + delay, retryAt),
    reason,
  })
  didLast(watch, reason, `could not look at the request of ${plan.slug}`)
  await sayOnce(watch, requestSubject(plan.slug), `${watch.name}: ${reason}`)
  return undefined
}

/**
 * Look at the request of one plan in review through `/makina-implement <plan>`'s own entry, and
 * wait for what it started. Its answer is said once while it does not change, so a request that
 * stays open is not reported on every pass. A look that started a run counts as the watch's one
 * attempt of the plan: a run that leaves the plan stopped or failed leaves it for a person, and the
 * watch never resumes it. The plan's request is still followed while it is in review,
 * but a run that left the delivery record as it was (a person stopped it, or it was refused) is not
 * started a second time: the watch then asks for the look alone, until the record changes. A run
 * scoped to one item asks for the look alone of every plan outside `own`, its item's plans: a
 * merged or closed request still settles, and no feedback round is started for another's plan.
 */
async function lookAtRequest(
  watch: WatchSession,
  plan: PlanInReview,
  own: ReadonlySet<string> | undefined,
): Promise<PassStep | undefined> {
  if (watch.control.signal.aborted) {
    return
  }
  const { slug } = plan
  doingNow(watch, `looking at the request of ${slug}`)
  const unanswered = watch.rounds.get(slug) === plan.state
  if (unanswered) {
    await sayOnce(
      watch,
      roundSubject(slug),
      `${watch.name}: the run it started for the request of ${slug} ended without answering it, so the watch starts no other for it and only follows the request; /${IMPLEMENT_COMMAND_NAME} ${slug} runs the feedback round.`,
    )
  }
  const recheck = await recheckSettings(watch)
  if (recheck !== undefined) {
    return recheck
  }
  let start: ImplementationStart
  try {
    const lookOnly =
      plan.feedbackStopped === true ||
      unanswered ||
      (own !== undefined && !own.has(slug)) ||
      !(await currentPlanSelected(watch.root, slug, watch.config.planFilter))
    start = await watch.ports.start(slug, watch.control.signal, lookOnly, watch.config)
  } catch (error) {
    return delayRequest(
      watch,
      plan,
      `could not look at the request of ${slug}: ${errorMessage(error)}`,
      HttpRequestError.retryTime(error),
    )
  }
  if (start.lookFailed !== undefined) {
    return delayRequest(watch, plan, refusalReason(start.lookFailed), start.retryAt)
  }
  if (start.selectionChanged) {
    return NEXT_PASS
  }
  watch.requestRetries.delete(slug)
  const text = start.result.content
  const settlement = settleStopping(watch.mode, slug, start)
  if (start.result.started === true) {
    watch.said.delete(roundSubject(slug))
    watch.said.delete(requestSubject(slug))
    didSomething(watch, `started a run for the request of ${slug}`)
    await settleAll(
      [settlement, recordAttempt(watch, slug, plan.state), say(watch, text)],
      `could not finish the feedback round of ${slug}`,
    )
  }
  if ((await settlement) === "halted") {
    return { kind: "halted", slug }
  }
  if (start.result.started === true || watch.control.signal.aborted) {
    return
  }
  didLast(watch, `looked at the request of ${slug}`)
  await sayOnce(watch, requestSubject(slug), text)
}

/**
 * Follow every request in review, oldest plan first, and answer the plans still in review after it.
 * A plan whose look left its run stopped (its request was closed without a merge) counts as
 * attempted, as a plan whose look started a run does. What keeps this watch and every later one
 * from resuming it into a second delivery is not that memory but its delivery record, which says
 * the request was closed ({@link sayLeftPlans}).
 */
async function followRequests(
  watch: WatchSession,
  own: ReadonlySet<string> | undefined,
  initialPlans: readonly DashboardPlan[],
): Promise<{ readonly held: PlanInReview[]; readonly plans: readonly DashboardPlan[] } | PassStep> {
  const busy = underwayReason(initialPlans)
  if (busy !== undefined) {
    return { kind: "wait", reason: busy }
  }
  const followed = followedRequests(initialPlans)
  const reviews = dueRequests(watch, followed)
  if (reviews.length === 0) {
    return { held: followed.filter((plan) => !plan.feedbackStopped), plans: initialPlans }
  }
  const looked = new Set<string>()
  const step = await findSequentially(reviews, async (plan) => {
    const outcome = await lookAtRequest(watch, plan, own)
    if (outcome === undefined) {
      looked.add(plan.slug)
    }
    return outcome
  })
  if (step?.kind === "halted" || (step !== undefined && looked.size === 0)) {
    return step
  }
  if (watch.control.signal.aborted) {
    return { held: [], plans: initialPlans }
  }
  // Only a wait may reuse the initial list. Refresh the blocker and its locks before
  // waiting, and always scan again before admitting work after a request lookup.
  const [only] = followed
  if (
    step === undefined &&
    watch.config.delivery &&
    followed.length === 1 &&
    only &&
    !only.feedbackStopped
  ) {
    const { checkpoint } = await readPlanCheckpoint(watch.root, only.slug, false)
    if (
      checkpoint?.phase === "review" &&
      deliveryState(checkpoint.delivery) === only.state &&
      (await observeRunState(watch.root, only.slug, checkpoint)).state === "review"
    ) {
      return { held: followed, plans: initialPlans }
    }
  }
  const plans = await readPlans(watch)
  await forEachSequentially(plans, async (plan) => {
    if (looked.has(plan.slug) && plan.execution === RUN_STATE_LABELS.stopped) {
      await recordAttempt(watch, plan.slug)
    }
  })
  if (step !== undefined) {
    return step
  }
  const reason = underwayReason(plans)
  if (reason !== undefined) {
    return { kind: "wait", reason }
  }
  return { held: inReview(plans), plans }
}

/** The wait of a watch whose delivered request holds the one place in flight. */
function reviewWait(watch: WatchSession, plan: PlanInReview): PassStep | RequestWait {
  const retry = watch.requestRetries.get(plan.slug)
  if (retry?.state === plan.state && retry.feedbackStopped === plan.feedbackStopped) {
    const keyed = `could not look at the request of ${plan.slug}`
    return {
      kind: "wait",
      reason: retry.reason,
      keyed,
      retryAt: retry.at,
    }
  }
  let request = "its request"
  if (plan.url !== undefined) {
    request = plan.url
  }
  return {
    kind: "wait",
    reason: `waiting for the merge of ${request} (${plan.slug}): with request delivery one plan is in flight at a time`,
  }
}

/** What a settled run means to the watch: a provider that halted it ends the watch, anything else goes on. */
function afterRun(slug: string, ending: RunEnding): PassStep {
  if (ending === "halted") {
    return { kind: "halted", slug }
  }
  return NEXT_PASS
}

/** Read the settings fresh, keeping them for the pass; a file that does not parse becomes a wait. */
async function readSettings(watch: WatchSession): Promise<PassStep | undefined> {
  try {
    watch.config = await loadFactoryConfig(watch.root)
    return undefined
  } catch (error) {
    return {
      kind: "wait",
      reason: `the factory settings cannot be read (${errorMessage(error)}); fix them and the watch carries on`,
    }
  }
}

/** A failed settings read waits; changed settings restart the pass with a fresh plan selection and tracker. */
async function recheckSettings(watch: WatchSession): Promise<PassStep | undefined> {
  const previous = watch.config
  const unreadable = await readSettings(watch)
  if (unreadable !== undefined) {
    return unreadable
  }
  if (!isDeepStrictEqual(previous, watch.config) || watch.control.signal.aborted) {
    return NEXT_PASS
  }
  return undefined
}

/** Check a scoped watch against the pass's settings and keep one resolution for both plans and intake. */
async function scopedTracker(watch: WatchSession): Promise<ResolvedTracker | PassStep | undefined> {
  const { item, config, root } = watch
  if (item === undefined) {
    return undefined
  }
  if (config.source === undefined) {
    return {
      kind: "ended",
      notice: `${watch.name} ended: the settings no longer name a tracker as the source of work, so item ${item} can be neither continued nor closed. Name the tracker in [source] again, then run /${IMPLEMENT_COMMAND_NAME} ${item} again.`,
    }
  }
  const { source } = config
  const resolved = await named("resolve the item's tracker", () =>
    resolveTracker({ root, config }, source),
  )
  if (resolved.target.tracker !== watch.tracker) {
    return {
      kind: "ended",
      notice: `${watch.name} ended: the configured tracker differs from the tracker it started with. Restore the original tracker for item ${item}, then run /${IMPLEMENT_COMMAND_NAME} ${item} again.`,
    }
  }
  return resolved
}

/**
 * The plans of the one item a scoped run implements, from the intake record that took it: none until
 * it is read. Undefined for the watch of every item, which runs any plan.
 */
async function itemPlans(
  watch: WatchSession,
  scoped: ResolvedTracker | undefined,
): Promise<ReadonlySet<string> | undefined> {
  const { item, root } = watch
  if (scoped === undefined || item === undefined) {
    return undefined
  }
  const record = await readIntakeRecord(root, scoped.target, item)
  return new Set(record?.plans ?? [])
}

/**
 * Say why each plan the watch would run is left for a person, once per plan while the reason does
 * not change: a plan whose delivered request was closed without a merge is never resumed by the
 * watch, however often it starts anew, since the saved run itself says so.
 */
async function sayLeftPlans(
  watch: WatchSession,
  own: ReadonlySet<string> | undefined,
  preloaded?: readonly DashboardPlan[],
): Promise<void> {
  const left = await named("read the plans", () =>
    plansLeftForPerson(watch.root, watch.config.planFilter, own, preloaded),
  )
  await forEachSequentially(left, (plan) =>
    sayOnce(watch, leftSubject(plan.slug), `${watch.name}: ${plan.reason}.`),
  )
}

/**
 * Run the next plan the watch has not attempted, among those the settings' plan filter selects and,
 * for a run scoped to one item, among `own`, its item's plans; a plan is attempted once per watch.
 * A competing run makes the watch wait. A cancellation before admission leaves the plan eligible
 * if the watch resumes after reload.
 */
async function runNextPlan(
  watch: WatchSession,
  own: ReadonlySet<string> | undefined,
  preloaded?: readonly DashboardPlan[],
): Promise<PassStep | undefined> {
  await sayLeftPlans(watch, own, preloaded)
  const unavailable = new Set([...watch.attempted, ...watch.deferredStarts.keys()])
  const target = await named("read the plans", () =>
    nextTarget(watch.root, unavailable, watch.config.planFilter, {
      only: own,
      plans: preloaded,
    }),
  )
  if (target === undefined) {
    return undefined
  }
  if (watch.control.signal.aborted) {
    return NEXT_PASS
  }
  const held = await inFlightBlocker(watch.root, target.slug, watch.config)
  if (held?.linkedReview !== undefined) {
    return followLinkedBlocker(watch, held.linkedReview)
  }
  if (held !== undefined) {
    return { kind: "wait", reason: refusalReason(held.refusal) }
  }
  doingNow(watch, `running ${target.slug}`)
  if (watch.said.has(deferredSubject(target.slug))) {
    return admitTarget(watch, target)
  }
  const done = new AbortController()
  const signal = AbortSignal.any([watch.control.signal, done.signal])
  const notice = say(watch, targetNotice(watch.name, target), signal)
  try {
    return await admitTarget(watch, target)
  } finally {
    done.abort()
    await notice
  }
}

async function admitTarget(watch: WatchSession, target: AutoTarget): Promise<PassStep> {
  const recheck = await recheckSettings(watch)
  if (recheck !== undefined) {
    return recheck
  }
  const { ending, waitReason, unstarted, deferredReason, selectionChanged } = await runModeTarget(
    watch.mode,
    target,
    watch.control.signal,
    { onAttempt: () => recordAttempt(watch, target.slug), config: watch.config },
  )
  if (selectionChanged) {
    return NEXT_PASS
  }
  if (waitReason !== undefined) {
    return { kind: "wait", reason: waitReason }
  }
  if (deferredReason !== undefined) {
    await deferStart(watch, target.slug, deferredReason)
    return NEXT_PASS
  }
  watch.said.delete(deferredSubject(target.slug))
  if (unstarted === undefined) {
    didSomething(watch, `ran ${target.slug}`)
  } else {
    watch.unstarted.set(
      target.slug,
      printableStart(refusalReason(unstarted), MAX_WATCH_STEP_CHARACTERS),
    )
    didSomething(watch, `could not start ${target.slug}`)
  }
  return afterRun(target.slug, ending)
}

/** Keep the plan eligible for a later poll and tell the conversation why it did not run. */
async function deferStart(watch: WatchSession, slug: string, cause: string): Promise<void> {
  const reason = printableStart(
    withoutSecrets(cause, secretValues(hostEnvironment(), [])),
    MAX_WATCH_STEP_CHARACTERS,
  )
  watch.deferredStarts.set(slug, reason)
  await sayOnce(watch, deferredSubject(slug), `${watch.name}: ${reason}`)
}

/** Do the first step of a pass that applies. */
async function passStep(watch: WatchSession): Promise<PassStep | RequestWait> {
  const unreadable = await readSettings(watch)
  if (unreadable !== undefined) {
    return unreadable
  }
  const scoped = await scopedTracker(watch)
  if (scoped !== undefined && "kind" in scoped) {
    return scoped
  }
  const { log, root, notify, control } = watch
  const read = plansForPass(() => readPlans(watch))
  doingNow(watch, "looking for a run under way")
  const underway = await awaitUnderwayRun(
    root,
    undefined,
    { name: watch.name, log, notify, signal: control.signal },
    read,
  )
  if (underway !== undefined) {
    await recordAttempt(watch, underway.slug)
    didSomething(watch, `waited for ${underway.slug} to settle`)
    return afterRun(underway.slug, underway.ending)
  }
  if (control.signal.aborted) {
    return NEXT_PASS
  }
  const plans = await read()
  const own = await named("read the item's plans", () => itemPlans(watch, scoped))
  const followed = await followRequests(watch, own, plans)
  if ("kind" in followed) {
    return followed
  }
  const {
    held: [held],
    plans: latestPlans,
  } = followed
  if (control.signal.aborted) {
    return NEXT_PASS
  }
  if (watch.config.delivery !== undefined && held !== undefined) {
    return reviewWait(watch, held)
  }
  return (await runNextPlan(watch, own, latestPlans)) ?? intakePass(watch, latestPlans, scoped)
}

/** A step error is a wait. A failed checkpoint ends the watch after any admitted run settles. */
function watchStep(watch: WatchSession): Promise<PassStep | RequestWait> {
  return passStep(watch).catch((error: unknown): PassStep => {
    if (someWrappedError(error, (cause) => cause instanceof WatchHistoryError)) {
      throw error
    }
    return { kind: "wait", reason: errorMessage(error) }
  })
}

export { watchStep }
