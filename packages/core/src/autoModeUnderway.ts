/**
 * The runs auto mode waits for rather than starts: a failed run the startup auto-resume pass
 * adopted for automatic repair, or a run another command started, in this process.
 */
import { backgroundRunKey } from "./backgroundRun.ts"
import { compareCodeUnits } from "./compare.ts"
import { countOf } from "./countText.ts"
import { loadDashboardPlans } from "./dashboard.ts"
import {
  DEPENDENCY_BLOCKED_TITLE,
  executionMayBeLive,
  offeredForImplementation,
  runRefusal,
} from "./dashboardRun.ts"
import { type DashboardPlan, RUN_STATE_LABELS } from "./dashboardTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import type { Log, RunEnding } from "./pluginContract.ts"
import type { Notifier } from "./sessionActivity.ts"
import { autoResumePassesSettled, autoResumePassPending, runEnding } from "./supervisedRuns.ts"

/** The refusal of a bare /makina-implement with no plan left to run. */
const NOTHING_TO_IMPLEMENT_TEXT =
  "No unfinished plan is waiting to be implemented; nothing was started."

/** The refusal of a bare implement that starts nothing, naming why each unfinished plan waits. */
function nothingToImplementText(held: readonly string[]): string {
  if (held.length === 0) {
    return NOTHING_TO_IMPLEMENT_TEXT
  }
  return `No plan can be started now, so nothing was started: ${held.join("; ")}.`
}

/** The full stop a refusal sentence ends with, dropped when several are joined into one sentence. */
const SENTENCE_END = /\.$/u

/** One plan whose run or automatic repair is under way, and how it ends. */
interface UnderwayPlan {
  readonly slug: string
  readonly ending: Promise<RunEnding>
}

/**
 * The unfinished plans whose run or automatic repair is already under way in this process,
 * in plan-number order. Auto mode waits for each instead of passing over a plan it cannot start.
 */
async function underwayPlans(root: string): Promise<UnderwayPlan[]> {
  const plans = await loadDashboardPlans(root)
  const underway: UnderwayPlan[] = []
  for (const plan of plans) {
    const ending = runEnding(backgroundRunKey(root, plan.slug))
    if (!plan.staged && plan.execution !== "complete" && ending !== undefined) {
      underway.push({ slug: plan.slug, ending })
    }
  }
  return underway.sort((left, right) => compareCodeUnits(left.slug, right.slug))
}

/**
 * Wait for this process's startup auto-resume pass, then for one unvisited plan whose run or
 * automatic repair is under way, so a failed run the pass adopted is awaited through its
 * repair instead of being started a second time, refused, and reported unfinished while the
 * repair runs. Answers the plan and how its run ended, or undefined when nothing is under way.
 */
async function awaitUnderwayRun(
  log: Log,
  root: string,
  notify: Notifier,
  visited: Set<string>,
): Promise<{ readonly slug: string; readonly ending: RunEnding } | undefined> {
  const say = (text: string): Promise<void> =>
    notify
      .notice(text)
      .catch((error: unknown) =>
        log(`makina auto mode could not say "${text}": ${errorMessage(error)}`),
      )
  if (autoResumePassPending()) {
    await say("Auto mode: waiting for the check of interrupted runs to finish.")
    await autoResumePassesSettled()
  }
  const run = (await underwayPlans(root)).find((plan) => !visited.has(plan.slug))
  if (run === undefined) {
    return undefined
  }
  visited.add(run.slug)
  await say(`Makina auto mode: ${run.slug} is already under way; waiting for it to settle.`)
  return { slug: run.slug, ending: await run.ending }
}

/**
 * Why each unfinished plan auto mode cannot start waits, in plan-number order: a run or repair
 * another makina session drives (one in this process is awaited instead), a stop or an
 * unverified lock, each named with its reason, and then one clause for the plans that wait only
 * on their dependencies, which a chain of plans would otherwise repeat once per link. A bare
 * implement that starts nothing names these, so a plan under repair elsewhere is never
 * reported as no plan waiting at all.
 */
async function heldPlanReasons(root: string): Promise<string[]> {
  const plans = (await loadDashboardPlans(root))
    .filter(
      (plan) => !plan.staged && plan.execution !== "complete" && !offeredForImplementation(plan),
    )
    .sort((left, right) => compareCodeUnits(left.slug, right.slug))
  const blocked = plans.filter((plan) => runRefusal(plan)?.title === DEPENDENCY_BLOCKED_TITLE)
  const reasons = plans
    .filter((plan) => !blocked.includes(plan))
    .flatMap((plan) => {
      const reason = heldPlanReason(plan)
      if (reason === undefined) {
        return []
      }
      return [reason]
    })
  if (blocked.length > 0) {
    const slugs = blocked.map((plan) => plan.slug).join(", ")
    reasons.push(`${countOf(blocked.length, "plan")} wait on unfinished dependencies (${slugs})`)
  }
  return reasons
}

/** Why one plan auto mode does not offer waits, or undefined when its own record states it completed. */
function heldPlanReason(plan: DashboardPlan): string | undefined {
  if (plan.execution === "repairing") {
    return `${plan.slug} is being repaired by another makina session`
  }
  return runRefusal(plan)?.message.replace(SENTENCE_END, "")
}

/**
 * Whether a plan auto mode does not run is still unfinished: another makina session holds it live
 * (a run, repair, start or stop), or it is in review, its request awaiting a merge.
 */
function heldUnfinished(plan: DashboardPlan): boolean {
  return executionMayBeLive(plan.execution) || plan.execution === RUN_STATE_LABELS.review
}

export { awaitUnderwayRun, heldPlanReasons, heldUnfinished, nothingToImplementText, underwayPlans }
