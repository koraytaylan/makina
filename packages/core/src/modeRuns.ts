/**
 * What the two modes that keep starting runs share, auto mode and the watch: the choice of the next
 * plan, the start of one plan through the entry `/makina-implement <plan>` uses and the wait for it,
 * and the stop a person asks of a mode, told apart from a plugin unload.
 */
import { requestStop, type StopSource, stopRequested } from "./checkpointStop.ts"
import { loadDashboardPlans } from "./dashboard.ts"
import { offeredForImplementation } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { settleAll } from "./dispose.ts"
import { errorMessage } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { leftReason, offeredPlans, scheduledPlans } from "./modePlanQueue.ts"
import { ignoreRejection } from "./noop.ts"
import { PlanReadError, runDependencies } from "./pluginAdmission.ts"
import type { ImplementDependencies, Log, RunEnding } from "./pluginContract.ts"
import { type ImplementationStart, startImplementationRun } from "./pluginImplementTool.ts"
import { forEachSequentially } from "./sequential.ts"
import type { Notifier } from "./sessionActivity.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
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

/** A plan a mode does not run, and why, in words that say what a person can do. */
interface LeftPlan {
  readonly slug: string
  readonly reason: string
}

/**
 * The plans a mode runs, in the order it runs them: the plans whose run stopped, failed or was
 * interrupted first, then the plans with no run of their own, each group in plan-number order. A
 * plan the dashboard would not offer is never run: a proposal, a landed plan, a plan in review, a
 * live or stopping run, an unverified lock, a plan behind its dependencies and a plan whose own
 * record states it completed. Nor is a plan left for a person ({@link plansLeftForPerson}). With
 * `filter` and `only`, among the plans they select. Each attempt removes its plan from that queue.
 */
async function autoImplementTargets(
  root: string,
  filter?: PlanFilter,
  preloaded?: readonly DashboardPlan[],
  selection: { only?: ReadonlySet<string>; attempted?: ReadonlySet<string> } = {},
): Promise<AutoTarget[]> {
  const plans = preloaded ?? (await loadDashboardPlans(root, "schedule"))
  const { only, attempted } = selection
  return scheduledPlans(offeredPlans(plans), filter, only, attempted).map(({ plan, resumed }) => ({
    slug: plan.slug,
    resumed,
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
  const plans = preloaded ?? (await loadDashboardPlans(root, "schedule"))
  return offeredPlans(plans).flatMap((plan) => {
    const reason = leftReason(plan)
    if (
      reason === undefined ||
      !planSelected(filter, plan) ||
      (only !== undefined && !only.has(plan.slug))
    ) {
      return []
    }
    return [{ slug: plan.slug, reason }]
  })
}

interface TargetSelector {
  readonly only?: ReadonlySet<string>
  readonly plans?: readonly DashboardPlan[]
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
  selector: ReadonlySet<string> | TargetSelector = {},
): Promise<AutoTarget | undefined> {
  let selection: TargetSelector
  if ("has" in selector) {
    selection = { only: selector }
  } else {
    selection = selector
  }
  const { only, plans } = selection
  const [next] = await autoImplementTargets(root, filter, plans, { only, attempted })
  return next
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
 * Checkpoint a counted start alongside the wait, keeping stop handling until the run settles even
 * if the checkpoint fails.
 */
async function runModeTarget(
  mode: ModeRun,
  { slug }: AutoTarget,
  signal: AbortSignal,
  onAttempt?: () => Promise<void>,
): Promise<{ ending: RunEnding; waitReason?: string; unstarted?: string }> {
  let start: ImplementationStart
  try {
    start = await mode.start(slug, signal)
  } catch (error) {
    if (signal.aborted) {
      return { ending: "unfinished", waitReason: errorMessage(error) }
    }
    if (error instanceof Error && error.cause instanceof PlanReadError) {
      const waitReason = `${slug} cannot start: ${error.cause.message}`
      return { ending: "unfinished", waitReason }
    }
    start = {
      result: { content: errorMessage(error), failed: true },
      settled: Promise.resolve("unfinished"),
    }
  }
  if (start.cancelled !== undefined || start.waitReason !== undefined) {
    return { ending: await start.settled, waitReason: start.waitReason ?? start.result.content }
  }
  // An admission repair may already be running while the chat receives its notice.
  const settlement = settleStopping(mode, slug, start.settled)
  const refused = start.result.started !== true
  const saved = onAttempt?.()
  const notice = refused && tellRefusal(mode, slug, start.result.content, signal)
  await settleAll([settlement, saved, notice], `could not finish the attempt of ${slug}`)
  const ending = await settlement
  if (refused && ending === "unfinished") {
    return { ending, unstarted: start.result.content }
  }
  return { ending }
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

/** Log a refusal and tell the conversation while the mode is active. */
function tellRefusal(mode: ModeRun, slug: string, cause: string, signal: AbortSignal) {
  const reason = `${mode.name} could not start ${slug}: ${cause}`
  mode.log(reason)
  return mode.notify.notice(reason, signal).catch((error: unknown) => {
    if (!(signal.aborted && error instanceof SessionInterruptedError)) {
      mode.log(`${mode.name} could not report ${slug}'s refusal: ${errorMessage(error)}`)
    }
  })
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
