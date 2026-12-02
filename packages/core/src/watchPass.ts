/**
 * One pass of the watch. Each pass reads the settings and the plans fresh, then does the first
 * of these that applies: wait for a run under way it did not start; follow every request in review
 * and, with request delivery, wait while one is still open; run the next plan it has not attempted;
 * take work from the tracker. A pass that found nothing to do, or whose step failed, ends in a wait,
 * so no pass repeats the same thing without the poll delay between.
 */
import { awaitUnderwayRun } from "./autoModeUnderway.ts"
import { compareCodeUnits } from "./compare.ts"
import { loadFactoryConfig } from "./config.ts"
import { loadDashboardPlans } from "./dashboard.ts"
import { RUN_STATE_LABELS } from "./dashboardTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { nextTarget, runModeTarget, settleStopping, targetNotice } from "./modeRuns.ts"
import type { RunEnding } from "./pluginContract.ts"
import { forEachSequentially } from "./sequential.ts"
import { intakePass, NEXT_PASS, type PassStep } from "./watchIntake.ts"
import { didSomething, say, sayOnce, WATCH_NAME, type WatchSession } from "./watchSession.ts"

/** A plan in review: its request's URL, when its checkpoint names it. */
interface PlanInReview {
  readonly slug: string
  readonly url?: string
}

/** The subject of what the watch last said about the request of `slug`. */
function requestSubject(slug: string): string {
  return `request ${slug}`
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

/** The plans in review, oldest plan first. */
async function plansInReview(root: string): Promise<PlanInReview[]> {
  const plans = await named("read the plans", () => loadDashboardPlans(root))
  return plans
    .filter((plan) => plan.execution === RUN_STATE_LABELS.review)
    .sort((left, right) => compareCodeUnits(left.slug, right.slug))
    .map((plan) => ({ slug: plan.slug, url: plan.checkpoint?.delivery?.url }))
}

/**
 * Look at the request of one plan in review through `/makina-implement <plan>`'s own entry, and
 * wait for what it started. Its answer is said once while it does not change, so a request that
 * stays open is not reported on every pass. A look that started a run counts as the watch's one
 * attempt of the plan: a run that leaves the plan stopped or failed leaves it for a person, and the
 * watch never resumes it. The plan's request is still looked at on every pass while it is in review.
 */
async function lookAtRequest(watch: WatchSession, slug: string): Promise<void> {
  if (watch.control.signal.aborted) {
    return
  }
  watch.activity.now = `looking at the request of ${slug}`
  let text: string
  try {
    const start = await watch.ports.start(slug, watch.mode.stop)
    text = start.result.content
    if (start.result.started === true) {
      watch.attempted.add(slug)
      watch.said.delete(requestSubject(slug))
      didSomething(watch, `started a run for the request of ${slug}`)
      await say(watch, text)
      await settleStopping(watch.mode, slug, start.settled)
      return
    }
    await start.settled
  } catch (error) {
    text = `${WATCH_NAME} could not look at the request of ${slug}: ${errorMessage(error)}`
  }
  watch.activity.last = `looked at the request of ${slug}`
  await sayOnce(watch, requestSubject(slug), text)
}

/** Follow every request in review, oldest plan first, and answer the plans still in review after it. */
async function followRequests(watch: WatchSession): Promise<PlanInReview[]> {
  const reviews = await plansInReview(watch.root)
  if (reviews.length === 0) {
    return []
  }
  await forEachSequentially(reviews, (plan) => lookAtRequest(watch, plan.slug))
  return plansInReview(watch.root)
}

/** The wait of a watch whose delivered request holds the one place in flight. */
function reviewWait(plan: PlanInReview): string {
  let request = "its request"
  if (plan.url !== undefined) {
    request = plan.url
  }
  return `waiting for the merge of ${request} (${plan.slug}): with request delivery one plan is in flight at a time`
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

/** Run the next plan the watch has not attempted; a plan is attempted once per watch. */
async function runNextPlan(watch: WatchSession): Promise<PassStep | undefined> {
  const target = await named("read the plans", () => nextTarget(watch.root, watch.attempted))
  if (target === undefined) {
    return undefined
  }
  if (watch.control.signal.aborted) {
    return NEXT_PASS
  }
  watch.attempted.add(target.slug)
  didSomething(watch, `started ${target.slug}`)
  watch.activity.now = `running ${target.slug}`
  await say(watch, targetNotice(WATCH_NAME, target))
  const ending = await runModeTarget(watch.mode, target)
  watch.activity.last = `ran ${target.slug}`
  return afterRun(target.slug, ending)
}

/** Do the first step of a pass that applies. */
async function passStep(watch: WatchSession): Promise<PassStep> {
  const unreadable = await readSettings(watch)
  if (unreadable !== undefined) {
    return unreadable
  }
  const { log, root, notify, attempted, control } = watch
  watch.activity.now = "looking for a run under way"
  const underway = await awaitUnderwayRun(root, attempted, {
    name: WATCH_NAME,
    log,
    notify,
    signal: control.signal,
  })
  if (underway !== undefined) {
    didSomething(watch, `waited for ${underway.slug} to settle`)
    return afterRun(underway.slug, underway.ending)
  }
  if (control.signal.aborted) {
    return NEXT_PASS
  }
  const inReview = await followRequests(watch)
  if (control.signal.aborted) {
    return NEXT_PASS
  }
  const [held] = inReview
  if (watch.config.delivery !== undefined && held !== undefined) {
    return { kind: "wait", reason: reviewWait(held) }
  }
  return (await runNextPlan(watch)) ?? intakePass(watch)
}

/** One pass's step; a step that failed is a wait that names its cause, never the end of the watch. */
function watchStep(watch: WatchSession): Promise<PassStep> {
  return passStep(watch).catch(
    (error: unknown): PassStep => ({ kind: "wait", reason: errorMessage(error) }),
  )
}

export { watchStep }
