/**
 * Runs that hold back auto mode and the watch. Only work supervised in this process has an
 * ending to await. The schedule also sees locks held by other sessions.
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
import { planSelected } from "./sourceFilter.ts"
import { autoResumePassesSettled, runEnding } from "./supervisedRuns.ts"
import type { PlanFilter } from "./types.ts"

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
async function underwayPlans(
  root: string,
  preloaded?: readonly DashboardPlan[],
): Promise<UnderwayPlan[]> {
  const plans = preloaded ?? (await loadDashboardPlans(root, "schedule"))
  const underway: UnderwayPlan[] = []
  for (const plan of plans) {
    const ending = runEnding(backgroundRunKey(root, plan.slug))
    if (!plan.staged && plan.execution !== "complete" && ending !== undefined) {
      underway.push({ slug: plan.slug, ending })
    }
  }
  return underway.sort((left, right) => compareCodeUnits(left.slug, right.slug))
}

/** The mode that waits: its name at the start of its notices, its log and conversation, and the signal that ends its wait. */
interface WaitingMode {
  readonly name: string
  readonly log: Log
  readonly notify: Notifier
  readonly signal: AbortSignal
}

/** `work`'s value, or undefined as soon as `signal` aborts; a work that is not awaited keeps running. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    return Promise.resolve(undefined)
  }
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = (): void => resolve(undefined)
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

/** Read once per selection pass, after any startup adoption has settled. */
function plansForPass(read: () => Promise<DashboardPlan[]>): () => Promise<DashboardPlan[]> {
  let snapshot: Promise<DashboardPlan[]> | undefined
  return () => {
    snapshot ??= read()
    return snapshot
  }
}

/**
 * Wait for this repository's startup auto-resume passes, then for one plan whose run or
 * automatic repair is under way, so a failed run the pass adopted is awaited through its
 * repair instead of being started a second time, refused, and reported unfinished while the
 * repair runs. Answers the plan and how its run ended, or undefined when nothing is under way.
 * A previous visit prevents another start, but never hides a new run of the same plan.
 * The mode's signal ends either wait at once and answers undefined: the run was not started by the
 * mode, so it is left to settle on its own.
 */
async function awaitUnderwayRun(
  root: string,
  visited: Set<string> | undefined,
  mode: WaitingMode,
  read?: () => Promise<DashboardPlan[]>,
): Promise<{ readonly slug: string; readonly ending: RunEnding } | undefined> {
  const { log, notify } = mode
  const say = (text: string): Promise<void> =>
    notify
      .notice(text, mode.signal)
      .catch((error: unknown) =>
        log(`${mode.name} could not say "${text}": ${errorMessage(error)}`),
      )
  await untilAborted(
    autoResumePassesSettled(root, async () => {
      if (!mode.signal.aborted) {
        await say(`${mode.name}: waiting for the check of interrupted runs to finish.`)
      }
    }),
    mode.signal,
  )
  if (mode.signal.aborted) {
    return undefined
  }
  const plans = await read?.()
  const [run] = await underwayPlans(root, plans)
  if (run === undefined || mode.signal.aborted) {
    return undefined
  }
  visited?.add(run.slug)
  await say(`${mode.name}: ${run.slug} is already under way; waiting for it to settle.`)
  const ending = await untilAborted(run.ending, mode.signal)
  if (ending === undefined) {
    return undefined
  }
  return { slug: run.slug, ending }
}

/**
 * Why each unfinished plan auto mode cannot start waits, in plan-number order: a run or repair
 * another makina session drives (one in this process is awaited instead), a stop or an
 * unverified lock, each named with its reason, and then one clause for the plans that wait only
 * on their dependencies, which a chain of plans would otherwise repeat once per link. A bare
 * implement that starts nothing names these, so a plan under repair elsewhere is never
 * reported as no plan waiting at all. With `filter`, only the plans it selects are named.
 */
async function heldPlanReasons(
  root: string,
  filter?: PlanFilter,
  preloaded?: readonly DashboardPlan[],
): Promise<string[]> {
  const plans = (preloaded ?? (await loadDashboardPlans(root, "schedule")))
    .filter(
      (plan) =>
        !plan.staged &&
        plan.execution !== "complete" &&
        !offeredForImplementation(plan) &&
        planSelected(filter, plan),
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
  if (plan.execution === "lock unverified") {
    return `${plan.slug} may be running; its lock cannot be verified: ${plan.lockError ?? "unknown owner"}`
  }
  if (plan.execution === "repairing") {
    return `${plan.slug} is being repaired by another makina session`
  }
  return runRefusal(plan)?.message.replace(SENTENCE_END, "")
}

/** The dashboard lists newest first. Any published plan can hold the checkout, even outside the filter. */
function underwayReason(plans: readonly DashboardPlan[]): string | undefined {
  const held = plans.findLast((plan) => executionMayBeLive(plan.execution))
  if (held !== undefined) {
    return heldPlanReason(held)
  }
}

/**
 * Whether a plan auto mode does not run is still unfinished: another makina session holds it live
 * (a run, repair, start or stop), its checkpoint is unreadable, or it is in review awaiting a merge.
 */
function heldUnfinished(plan: DashboardPlan): boolean {
  return (
    executionMayBeLive(plan.execution) ||
    plan.execution === RUN_STATE_LABELS.review ||
    plan.execution === "unreadable"
  )
}

export type { WaitingMode }
export {
  awaitUnderwayRun,
  heldPlanReason,
  heldPlanReasons,
  heldUnfinished,
  nothingToImplementText,
  plansForPass,
  underwayPlans,
  underwayReason,
}
