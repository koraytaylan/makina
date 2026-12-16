/**
 * What the two modes that keep starting runs share, auto mode and the watch: the choice of the next
 * plan, the start of one plan through the entry `/makina-implement <plan>` uses and the wait for it,
 * and the stop a person asks of a mode, told apart from a plugin unload.
 */
import { requestStop, type StopSource, stopRequested } from "./checkpointStop.ts"
import { compareCodeUnits } from "./compare.ts"
import { loadDashboardPlans } from "./dashboard.ts"
import { offeredForImplementation } from "./dashboardRun.ts"
import type { DashboardPlan, RunStateLabel } from "./dashboardTypes.ts"
import {
  closeSeen,
  feedbackLeft,
  feedbackLeftForPerson,
  leftForPerson,
} from "./deliverySettlement.ts"
import { errorMessage } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { ignoreRejection } from "./noop.ts"
import { runDependencies } from "./pluginAdmission.ts"
import type { ImplementDependencies, Log, RunEnding } from "./pluginContract.ts"
import { type ImplementationStart, startImplementationRun } from "./pluginImplementTool.ts"
import { forEachSequentially } from "./sequential.ts"
import type { Notifier } from "./sessionActivity.ts"
import { planSelected } from "./sourceFilter.ts"
import type { PlanFilter } from "./types.ts"

/** One plan a mode runs: the run it resumes, or the plan it starts. */
interface AutoTarget {
  readonly slug: string
  /** Whether the plan's own run is resumed rather than started from the beginning. */
  readonly resumed: boolean
}

/**
 * The start of one plan through the entry `/makina-implement <plan>` uses; `signal` cancels a start
 * not yet admitted. `withoutRound` asks a delivered plan's start for the look at its request alone,
 * so changes a reviewer requested start no feedback round.
 */
type PlanStart = (
  slug: string,
  signal: AbortSignal,
  withoutRound?: boolean,
) => Promise<ImplementationStart>

/** One mode serving one conversation, as the plans it runs see it. */
interface ModeRun {
  /** How the mode is named at the start of its notices, such as "Makina auto mode". */
  readonly name: string
  readonly root: string
  readonly log: Log
  readonly notify: Notifier
  readonly start: PlanStart
  /** Aborted only when a person stops the mode (see {@link personStop}). */
  readonly stop: AbortSignal
  /**
   * The stop source a person's stop writes on the run the mode started, unless that run already has
   * a marker; absent, the mode leaves its run to the kill switch's own marker.
   */
  readonly runStopSource?: StopSource
}

/**
 * The run states whose plan a mode resumes before it starts a plan with no run of its own: a
 * stopped, failed or interrupted run left work that a resume continues.
 */
const RESUMED_EXECUTIONS: ReadonlySet<RunStateLabel> = new Set(["stopped", "failed", "interrupted"])

/** A plan a mode does not run, and why, in words that say what a person can do. */
interface LeftPlan {
  readonly slug: string
  readonly reason: string
}

/** The plans the dashboard would offer among those `filter` selects, in plan-number order. */
async function offeredPlans(
  root: string,
  filter: PlanFilter | undefined,
  preloaded?: readonly DashboardPlan[],
): Promise<DashboardPlan[]> {
  const plans = preloaded ?? (await loadDashboardPlans(root, "schedule"))
  return plans
    .filter(offeredForImplementation)
    .filter((plan) => planSelected(filter, plan))
    .sort((left, right) => compareCodeUnits(left.slug, right.slug))
}

/**
 * Why a mode leaves the saved run of `plan` to a person, or undefined when it resumes it. A run
 * whose delivery record says its request's close was seen is delivered as a second request by a
 * resume, which only a person who names the plan asks for: the mode decides from the record alone,
 * here and again in its own start, which reads the record fresh ({@link planStart}). A record that
 * does not say so is resumed: the start's own look at the request, and the delivery after it, stop
 * on a close nobody was told of before anything is pushed or opened, and record it. A run that
 * keeps a feedback round is resumed too, since its resume answers the request it has.
 */
function leftReason(plan: DashboardPlan): string | undefined {
  const delivery = plan.checkpoint?.delivery
  if (closeSeen(delivery)) {
    return leftForPerson(plan.slug, delivery)
  }
  if (feedbackLeft(delivery)) {
    return feedbackLeftForPerson(plan.slug, delivery)
  }
  return undefined
}

/**
 * The plans a mode runs, in the order it runs them: the plans whose run stopped, failed or was
 * interrupted first, then the plans with no run of their own, each group in plan-number order. A
 * plan the dashboard would not offer is never run: a proposal, a landed plan, a plan in review, a
 * live or stopping run, an unverified lock, a plan behind its dependencies and a plan whose own
 * record states it completed. Nor is a plan left for a person ({@link plansLeftForPerson}). With
 * `filter`, only the plans it selects are run.
 */
async function autoImplementTargets(
  root: string,
  filter?: PlanFilter,
  preloaded?: readonly DashboardPlan[],
): Promise<AutoTarget[]> {
  const offered = (await offeredPlans(root, filter, preloaded)).filter(
    (plan) => leftReason(plan) === undefined,
  )
  const resumed = offered.filter((plan) => RESUMED_EXECUTIONS.has(plan.execution))
  const fresh = offered.filter((plan) => !RESUMED_EXECUTIONS.has(plan.execution))
  return [...resumed, ...fresh].map((plan) => ({
    slug: plan.slug,
    resumed: RESUMED_EXECUTIONS.has(plan.execution),
  }))
}

/**
 * The plans a mode would run but leaves for a person, each with why, in plan-number order: a
 * delivered plan whose request was closed without a merge, once that close was told. With `filter`
 * and `only`, among the plans they select, as for {@link nextTarget}.
 */
async function plansLeftForPerson(
  root: string,
  filter?: PlanFilter,
  only?: ReadonlySet<string>,
  preloaded?: readonly DashboardPlan[],
): Promise<LeftPlan[]> {
  const offered = await offeredPlans(root, filter, preloaded)
  return offered.flatMap((plan) => {
    const reason = leftReason(plan)
    if (reason === undefined || (only !== undefined && !only.has(plan.slug))) {
      return []
    }
    return [{ slug: plan.slug, reason }]
  })
}

interface TargetSelector {
  readonly only?: ReadonlySet<string>
  readonly plans?: readonly DashboardPlan[]
}

function isTargetSelector(
  value: ReadonlySet<string> | TargetSelector | undefined,
): value is TargetSelector {
  return value !== undefined && !(value instanceof Set)
}

/**
 * Tell, through `tell`, why each plan a mode would run is left for a person
 * ({@link plansLeftForPerson}), once per plan: `told` holds the plans already named.
 */
async function tellLeftPlans(
  root: string,
  selection: { readonly filter?: PlanFilter; readonly plans?: readonly DashboardPlan[] },
  told: Set<string>,
  tell: (reason: string) => Promise<unknown>,
): Promise<void> {
  const { filter, plans: preloaded } = selection
  const left = await plansLeftForPerson(root, filter, undefined, preloaded)
  await forEachSequentially(
    left.filter((plan) => !told.has(plan.slug)),
    async (plan) => {
      told.add(plan.slug)
      await tell(plan.reason)
    },
  )
}

/**
 * The first plan of {@link autoImplementTargets} the mode has not attempted, read fresh; with
 * `only`, among the plans it names alone.
 */
async function nextTarget(
  root: string,
  attempted: ReadonlySet<string>,
  filter?: PlanFilter,
  selector?: ReadonlySet<string> | TargetSelector,
): Promise<AutoTarget | undefined> {
  let only: ReadonlySet<string> | undefined
  let preloaded: readonly DashboardPlan[] | undefined
  if (isTargetSelector(selector)) {
    ;({ only, plans: preloaded } = selector)
  } else {
    only = selector
  }
  return (await autoImplementTargets(root, filter, preloaded)).find(
    (candidate) =>
      !attempted.has(candidate.slug) && (only === undefined || only.has(candidate.slug)),
  )
}

/**
 * How many unfinished plans `filter` leaves out of what a mode would run now or once their
 * dependencies land; zero without a filter.
 */
async function plansLeftOut(
  root: string,
  filter: PlanFilter | undefined,
  preloaded?: readonly DashboardPlan[],
): Promise<number> {
  if (filter === undefined) {
    return 0
  }
  const plans = preloaded ?? (await loadDashboardPlans(root, "schedule"))
  return plans.filter(
    (plan) =>
      !(plan.staged || planSelected(filter, plan)) &&
      (offeredForImplementation(plan) || plan.dependencyBlockers !== undefined),
  ).length
}

/**
 * The start of a plan in `input`'s checkout for its conversation, by a mode: the plan is loaded and
 * checked, then started as `/makina-implement <plan>` starts it, except that a run whose record
 * says its request's close was seen is left for a person, also when the record said so only after
 * the mode chose the plan. `auto` marks a run auto mode starts, so a plugin reload's resume marker
 * carries auto mode on.
 */
function planStart(
  dependencies: ImplementDependencies,
  input: { readonly sessionId: string; readonly root: string },
  auto?: ReadonlySet<string>,
): PlanStart {
  const { api, log, toolCalling, onTaskStage } = dependencies
  return async (slug, signal, withoutRound) => {
    const deps = await runDependencies(
      {
        api,
        log,
        root: input.root,
        [INVOKING_SESSION_ID_KEY]: input.sessionId,
        toolCalling,
        onTaskStage,
      },
      slug,
    )
    return startImplementationRun(
      dependencies,
      deps,
      { [SESSION_ID_FIELD]: input.sessionId, signal },
      { auto, withoutRound, byMode: true },
    )
  }
}

/**
 * A signal that aborts when `control` aborts while `parent` has not: a person's stop of a mode,
 * never the plugin unload that also ends the mode's control. An abort is dispatched after its
 * signal is marked aborted, so an unload is already visible on `parent` when `control` follows it.
 */
function personStop(control: AbortSignal, parent: AbortSignal): AbortSignal {
  const stopped = new AbortController()
  const onAbort = (): void => {
    if (!parent.aborted) {
      stopped.abort(control.reason)
    }
  }
  if (control.aborted) {
    onAbort()
  } else {
    control.addEventListener("abort", onAbort, { once: true })
  }
  return stopped.signal
}

/**
 * Run one plan of a mode: it resumes the plan's own run or starts it, and waits for the run to
 * settle, and answers how it ended. A busy admission returns its wait reason and a cancelled
 * admission lets the mode finish without counting the plan. A refusal leaves the plan unfinished
 * and is reported with its cause. A start an automatic repair takes over waits through that repair.
 */
async function runModeTarget(
  mode: ModeRun,
  target: AutoTarget,
  signal: AbortSignal,
): Promise<{ ending: RunEnding; waitReason?: string; unstarted?: string }> {
  try {
    const start = await mode.start(target.slug, signal)
    if (start.cancelled !== undefined || start.waitReason !== undefined) {
      return { ending: await start.settled, waitReason: start.waitReason ?? start.result.content }
    }
    // An admission repair may already be running while the chat receives its notice.
    const settlement = settleStopping(mode, target.slug, start.settled)
    if (start.result.started !== true) {
      const [ending] = await Promise.all([
        settlement,
        reportUnstarted(mode, target.slug, start.result.content),
      ])
      if (ending === "unfinished") {
        return { ending, unstarted: start.result.content }
      }
      return { ending }
    }
    return { ending: await settlement }
  } catch (error) {
    const unstarted = errorMessage(error)
    await reportUnstarted(mode, target.slug, unstarted)
    return { ending: "unfinished", unstarted }
  }
}

/**
 * Wait for the run of `slug` the mode started to settle. When a person stops a mode that stops its
 * own run, the run's stop marker is written at once, and the wait goes on until the run settled.
 */
async function settleStopping(
  mode: ModeRun,
  slug: string,
  settled: Promise<RunEnding>,
): Promise<RunEnding> {
  const source = mode.runStopSource
  if (source === undefined) {
    return settled
  }
  const onStop = (): void => ignoreRejection(stopStartedRun(mode, slug, source))
  if (mode.stop.aborted) {
    onStop()
  } else {
    mode.stop.addEventListener("abort", onStop, { once: true })
  }
  try {
    return await settled
  } finally {
    mode.stop.removeEventListener("abort", onStop)
  }
}

/**
 * Write the stop marker of the run the mode started, unless the run already has one: a marker the
 * kill switch wrote names the run's real cause. A run that already ended has nothing to stop, which
 * is logged, never reported.
 */
async function stopStartedRun(mode: ModeRun, slug: string, source: StopSource): Promise<void> {
  try {
    if (await stopRequested(mode.root, slug)) {
      return
    }
    await requestStop(mode.root, slug, source)
  } catch (error) {
    mode.log(`${mode.name} wrote no stop marker for ${slug}: ${errorMessage(error)}`)
  }
}

/** Log and tell the conversation why the mode could not start a plan, so a refusal is never silent. */
async function reportUnstarted(mode: ModeRun, slug: string, cause: string): Promise<void> {
  const reason = `could not start ${slug}: ${cause}`
  mode.log(`${mode.name} ${reason}`)
  await mode.notify
    .notice(`${mode.name} ${reason}`)
    .catch((error: unknown) =>
      mode.log(`${mode.name} could not report ${slug}'s refusal: ${errorMessage(error)}`),
    )
}

/** The notice of the plan a mode runs next. */
function targetNotice(name: string, target: AutoTarget): string {
  if (target.resumed) {
    return `${name}: resuming ${target.slug}.`
  }
  return `${name}: implementing ${target.slug}.`
}

export type { AutoTarget, ModeRun, PlanStart }
export {
  autoImplementTargets,
  nextTarget,
  personStop,
  planStart,
  plansLeftForPerson,
  plansLeftOut,
  runModeTarget,
  settleStopping,
  targetNotice,
  tellLeftPlans,
}
