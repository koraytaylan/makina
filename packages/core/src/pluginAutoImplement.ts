/**
 * Auto mode: a bare /makina-implement resumes the plans whose run stopped and implements
 * the remaining plans, one after another, until no unfinished plan is left.
 */

import {
  awaitUnderwayRun,
  heldPlanReasons,
  nothingToImplementText,
  plansForPass,
  underwayPlans,
  underwayReason,
} from "./autoModeUnderway.ts"
import { readAutoResumeMarker } from "./backgroundRun.ts"
import { IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import { compareCodeUnits } from "./compare.ts"
import { loadFactoryConfig } from "./config.ts"
import { countOf } from "./countText.ts"
import { type DashboardPlanPoll, loadDashboardPlans } from "./dashboard.ts"
import { unfinishedPlan } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { type AutoModeEnd, autoDeliveredNotice, endAfter } from "./deliveredEnding.ts"
import { errorMessage } from "./errorMessage.ts"
import { journalFailure } from "./journal.ts"
import type { ModeControl } from "./modeAttempts.ts"
import { autoModeKeptOut, startAutoModeControl } from "./modeControl.ts"
import { LeftPlanNotices, leftPlanReasons, withModeNotice } from "./modeNotices.ts"
import {
  type AutoTarget,
  autoImplementTargets,
  type ModeRun,
  nextTarget,
  type PlanStart,
  personStop,
  planStart,
  plansLeftForPerson,
  plansLeftOut,
  runModeTarget,
  targetNotice,
} from "./modeRuns.ts"
import { ignoreRejection } from "./noop.ts"
import { trailingPeriodPattern } from "./patterns.ts"
import { type AutoEnding, type ShownAutoMode, showAutoMode } from "./pluginAutoShown.ts"
import type { ImplementDependencies, Log, MakinaToolResult, RunEnding } from "./pluginContract.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { notifier } from "./sessionActivity.ts"
import { planSelected } from "./sourceFilter.ts"
import { planSelection, plansLeftOutText } from "./sourceSelection.ts"
import type { FactoryConfig, PlanFilter } from "./types.ts"

/** The conversation and checkout one auto mode serves, and the plans it chooses from. */
interface AutoModeInput {
  readonly sessionId: string
  readonly root: string
  readonly planPoll?: DashboardPlanPoll
  /** The settings' plan filter: auto mode starts and resumes only the plans it selects. */
  readonly planFilter?: PlanFilter
}

/** Auto mode as the plans it runs see it, with the plan filter it chooses them by. */
type AutoMode = Omit<ModeRun, "start"> &
  Pick<ModeControl, "publishAttempts"> & {
    planFilter?: PlanFilter
    readonly startFor: (config: FactoryConfig) => PlanStart
    readonly visited: Set<string>
    readonly planPoll: DashboardPlanPoll
    /** Auto mode on the Now view, when it could be shown there. */
    readonly shown: ShownAutoMode | undefined
  }

/** The run auto mode carries on from after a plugin reload: its plan, and how it settles. */
interface PreviousRun {
  readonly visited: ReadonlySet<string>
  readonly slug: string
  readonly ending: Promise<RunEnding>
}

/** Auto mode as its start registered it: its control, and itself on the Now view. */
interface RegisteredAutoMode {
  readonly control: ModeControl
  readonly shown: ShownAutoMode | undefined
}

/** Auto mode's name at the start of its notices. */
const AUTO_MODE_NAME = "Makina auto mode"

/** The line a started auto mode answers with. */
const AUTO_MODE_TEXT =
  "Makina auto mode started: it resumes the stopped runs and implements the remaining plans, one after another, until no unfinished plan is left."

class AutoReadError extends Error {
  readonly subject: "plans" | "settings"

  constructor(subject: "plans" | "settings", { cause }: { cause: unknown }) {
    super(errorMessage(cause), { cause })
    this.subject = subject
  }
}

async function autoSettings(root: string): Promise<FactoryConfig> {
  try {
    return await loadFactoryConfig(root)
  } catch (error) {
    throw new AutoReadError("settings", { cause: error })
  }
}

async function readAutoPlans(root: string, poll: DashboardPlanPoll): Promise<DashboardPlan[]> {
  try {
    return await loadDashboardPlans(root, "schedule", poll)
  } catch (error) {
    throw new AutoReadError("plans", { cause: error })
  }
}

/** Cancel a late progress message before announcing the selection. Delivery never holds up a scan. */
function chooseFromPlans(
  mode: Pick<AutoMode, "root" | "planPoll" | "notify" | "log" | "shown">,
  parent: AbortSignal,
  which: "first" | "next",
): Promise<DashboardPlan[]> {
  mode.shown?.note(`Reading the plans to choose the ${which} one to implement.`)
  return withModeNotice(
    { ...mode, name: AUTO_MODE_NAME },
    `Auto mode: reading the plans to choose the ${which} one to implement.`,
    parent,
    () => readAutoPlans(mode.root, mode.planPoll),
  )
}

/** Count excluded work separately, using the same snapshot and selection as the scheduler. */
async function unfinishedPlans({ root, planPoll, planFilter }: AutoMode) {
  const plans = await readAutoPlans(root, planPoll)
  const selected = plans
    .filter((plan) => unfinishedPlan(plan) && planSelected(planFilter, plan))
    .map((plan) => {
      const error = plan.checkpointError ?? plan.readError
      if (error === undefined) {
        return plan.slug
      }
      return `${plan.slug} (${error})`
    })
    .sort(compareCodeUnits)
  const excluded = plansLeftOutText(planFilter, await plansLeftOut(root, planFilter, plans))
  return { selected, excluded }
}

/** Acquire auto mode's exclusive control or return a user-facing refusal result. */
async function acquireAutoControl(
  dependencies: ImplementDependencies,
  root: string,
): Promise<{ control: ModeControl } | { refusal: MakinaToolResult }> {
  try {
    const control = await startAutoModeControl(root, dependencies.lifetime.signal, {
      onCleanupFailure: (step, error) =>
        dependencies.log(`${AUTO_MODE_NAME} could not ${step}: ${errorMessage(error)}`),
    })
    return { control }
  } catch (error) {
    journalFailure("auto mode start", error)
    return {
      refusal: {
        content: `${AUTO_MODE_NAME} did not start: its stop control could not be registered (${errorMessage(error)}), so nothing was run. Run /${IMPLEMENT_COMMAND_NAME} again.`,
        failed: true,
      },
    }
  }
}

/**
 * Start auto mode for one conversation and answer the command's line. The work itself runs
 * detached for the plugin's lifetime: each run's report reaches the conversation as it
 * settles, and the next plan starts after it. A watch of the repository refuses it, since both
 * would start the same plans, and so does one that may run under a lock that cannot be verified.
 */
async function startAutoImplement(
  dependencies: ImplementDependencies,
  input: AutoModeInput,
): Promise<MakinaToolResult> {
  const keptOut = await autoModeKeptOut(input.root)
  if (keptOut !== undefined) {
    return { content: `${AUTO_MODE_NAME} refused: ${keptOut}.`, failed: true }
  }
  const { planFilter } = await loadFactoryConfig(input.root)
  const acquired = await acquireAutoControl(dependencies, input.root)
  if ("refusal" in acquired) {
    return acquired.refusal
  }
  const { control } = acquired
  let started = false
  const shown = await showAutoMode(input.root, dependencies.log)
  try {
    const planPoll: DashboardPlanPoll = {}
    const notify = notifier(dependencies.api, input.sessionId)
    const plans = await chooseFromPlans(
      { root: input.root, planPoll, notify, log: dependencies.log, shown },
      control.signal,
      "first",
    )
    const targets = await autoImplementTargets(input.root, planFilter, plans)
    // A run under way in this process is waited for, so it is not "nothing to implement".
    if (targets.length === 0 && (await underwayPlans(input.root, plans)).length === 0) {
      return { content: await nothingStartedText(input.root, planFilter, plans), failed: true }
    }
    startAutoModeInBackground(dependencies, { ...input, planFilter, planPoll }, undefined, {
      control,
      shown,
    })
    started = true
    return { content: AUTO_MODE_TEXT, started: true }
  } catch (error) {
    if (!(error instanceof AutoReadError)) {
      throw error
    }
    const cause = autoPlanReadFailure(dependencies.log, error)
    return {
      content: `${AUTO_MODE_NAME} refused: could not read the plans: ${cause}`,
      failed: true,
    }
  } finally {
    if (!started) {
      await shown?.settle()
      await control.dispose()
    }
  }
}

/**
 * Why a bare implement starts nothing: each unfinished plan it selects that waits or is left for a
 * person, and how many its filter leaves out.
 */
async function nothingStartedText(
  root: string,
  filter: PlanFilter | undefined,
  plans: readonly DashboardPlan[],
): Promise<string> {
  const held = await heldPlanReasons(root, filter, plans)
  held.push(...leftPlanReasons(await plansLeftForPerson(root, filter, undefined, plans)))
  const leftOut = plansLeftOutText(filter, await plansLeftOut(root, filter, plans))
  if (leftOut !== undefined) {
    held.push(leftOut)
  }
  return nothingToImplementText(held)
}

/**
 * Run auto mode detached for the plugin's lifetime. `previous` is the run a plugin reload
 * interrupted that this instance resumed for auto mode: auto mode waits for its settlement
 * and then carries on with the plans that remain, never running that plan twice.
 */
function startAutoModeInBackground(
  dependencies: ImplementDependencies,
  input: AutoModeInput,
  previous?: PreviousRun,
  registered?: RegisteredAutoMode,
): void {
  ignoreRejection(
    dependencies.lifetime.hold(runAutoMode(dependencies, input, previous, registered)),
  )
}

/**
 * Register auto mode with its stop control for as long as it runs, so a kill switch ends the mode
 * itself, and run it; the control is released on every way out. A mode whose control cannot be
 * registered runs nothing and says why.
 */
async function runAutoMode(
  dependencies: ImplementDependencies,
  input: AutoModeInput,
  previous?: PreviousRun,
  registered?: RegisteredAutoMode,
): Promise<void> {
  const { log, lifetime } = dependencies
  const notify = notifier(dependencies.api, input.sessionId)
  const say = (text: string): Promise<void> =>
    notify
      .outcome(text)
      .catch((error: unknown) =>
        log(`${AUTO_MODE_NAME} could not report its end: ${errorMessage(error)}`),
      )
  let control = registered?.control
  let shown = registered?.shown
  if (control === undefined) {
    const acquired = await acquireAutoControl(dependencies, input.root)
    if ("refusal" in acquired) {
      shown = await showAutoMode(input.root, log)
      await shown?.settle({ notice: acquired.refusal.content, lasting: true })
      await say(acquired.refusal.content)
      return
    }
    ;({ control } = acquired)
    shown = await showAutoMode(input.root, log)
  }
  let ending: AutoEnding | undefined
  try {
    const visited = new Set(previous?.visited)
    const mode: AutoMode = {
      visited,
      publishAttempts: control.publishAttempts,
      name: AUTO_MODE_NAME,
      root: input.root,
      log,
      notify,
      startFor: (config) => planStart(dependencies, input, { visited, config }),
      stop: personStop(control.signal, lifetime.signal),
      planFilter: input.planFilter,
      planPoll: input.planPoll ?? {},
      shown,
    }
    ending = await autoModeEnding(mode, control.signal, previous)
  } catch (error) {
    ending = { notice: `${AUTO_MODE_NAME} failed: ${errorMessage(error)}`, lasting: true }
    throw error
  } finally {
    await shown?.settle(ending)
    await control.dispose()
  }
  await say(ending.notice)
}

/** Run auto mode to its end and answer the notice it ends with. */
async function autoModeEnding(
  mode: AutoMode,
  ended: AbortSignal,
  previous: PreviousRun | undefined,
): Promise<AutoEnding> {
  const { visited } = mode
  let end: AutoModeEnd | undefined
  if (previous) {
    visited.add(previous.slug)
    await mode.publishAttempts(visited)
    end = await endAfter(mode.log, mode.root, {
      slug: previous.slug,
      ending: await previous.ending,
    })
  }
  if (end === undefined) {
    try {
      end = await runRemainingPlans(mode, ended, visited)
    } catch (error) {
      if (!(error instanceof AutoReadError)) {
        throw error
      }
      end = autoInterruption(mode, ended)
      if (end) {
        return autoEndNotice(mode, end)
      }
      if (error.subject === "settings") {
        const notice = `${AUTO_MODE_NAME} ended after ${countOf(visited.size, "plan")} attempted. It could not read the settings: ${error.message}. Check factory.toml and run /${IMPLEMENT_COMMAND_NAME} again.`
        return { notice, lasting: true }
      }
      const cause = autoPlanReadFailure(mode.log, error)
      return { notice: autoUnreadableNotice(visited.size, cause), lasting: true }
    }
  }
  return autoEndNotice(mode, end)
}

/** A lock with no local settlement to await ends auto mode without spending the next attempt. */
async function nextAutoTarget(
  mode: AutoMode,
  plans: readonly DashboardPlan[],
  deferred: ReadonlySet<string>,
): Promise<AutoTarget | AutoModeEnd> {
  const unavailable = new Set([...mode.visited, ...deferred])
  const target = await nextTarget(mode.root, unavailable, mode.planFilter, { plans })
  if (!target) {
    return { kind: "finished" }
  }
  const reason = underwayReason(plans)
  if (reason !== undefined) {
    return { kind: "busy", slug: target.slug, reason }
  }
  return target
}

async function refreshSelection(
  mode: AutoMode,
  plans: DashboardPlan[],
  leftNotices: LeftPlanNotices,
  ended: AbortSignal,
) {
  const { root, notify, log } = mode
  const { planFilter } = await autoSettings(root)
  if (mode.planFilter?.title !== planFilter?.title) {
    mode.planFilter = planFilter
    await notify
      .notice(
        `${AUTO_MODE_NAME}: selection changed. Now considering ${planSelection(planFilter)}.`,
        ended,
      )
      .catch((error: unknown) =>
        log(`${AUTO_MODE_NAME} could not announce the selection: ${errorMessage(error)}`),
      )
  }
  leftNotices.offer(await plansLeftForPerson(root, mode.planFilter, undefined, plans))
}

/**
 * Run each plan that is left, in order, until none is, the provider halts the mode, a person stops
 * it or the plugin unloads. Each attempt runs one plan and asks for the next one; the plans are
 * read again every time, so a plan whose dependencies land during the run becomes runnable, and a
 * plan is run at most once, so a plan that fails never keeps the mode in a loop. A plan left for a
 * person is named once and never run. An unreadable plan deferred at admission is left for a new
 * invocation without spending an attempt. `ended` is the mode's control: aborted by a stop or an
 * unload, it starts nothing further.
 */
function runRemainingPlans(
  mode: AutoMode,
  ended: AbortSignal,
  visited: Set<string>,
): Promise<AutoModeEnd> {
  const { log, root } = mode
  const leftNotices = new LeftPlanNotices(mode, ended, false)
  const deferred = new Set<string>()
  return repeatSequentially(async (): Promise<AutoModeEnd | typeof REPEAT> => {
    const interruption = autoInterruption(mode, ended)
    if (interruption) {
      return interruption
    }
    const read = plansForPass(() => {
      // Admission already announced the first selection. Refresh silently until a plan is attempted.
      if (visited.size === 0) {
        return readAutoPlans(root, mode.planPoll)
      }
      return chooseFromPlans(mode, ended, "next")
    })
    const waiting = (note: string) => mode.shown?.note(note)
    const underway = await awaitUnderwayRun(
      root,
      visited,
      { ...mode, signal: ended, waiting },
      read,
    )
    if (underway !== undefined) {
      await mode.publishAttempts(visited)
      return (await endAfter(log, root, underway)) ?? REPEAT
    }
    if (ended.aborted) {
      return REPEAT
    }
    const plans = await read()
    await refreshSelection(mode, plans, leftNotices, ended)
    const target = await nextAutoTarget(mode, plans, deferred)
    if (ended.aborted) {
      return REPEAT
    }
    if ("kind" in target) {
      return target
    }
    return runAutoTarget(mode, target, ended, deferred)
  }).finally(() => leftNotices.close())
}

async function runAutoTarget(
  mode: AutoMode,
  target: AutoTarget,
  ended: AbortSignal,
  deferred: Set<string>,
): Promise<AutoModeEnd | typeof REPEAT> {
  const { log, root, notify, visited } = mode
  mode.shown?.note(`Implementing ${target.slug}.`)
  // A settings or title edit before admission invalidates the choice without spending an attempt.
  const result = await withModeNotice(
    mode,
    targetNotice(AUTO_MODE_NAME, target),
    ended,
    async () => {
      const config = await autoSettings(root)
      if (config.planFilter?.title !== mode.planFilter?.title || ended.aborted) {
        return { selectionChanged: true as const }
      }
      return runModeTarget({ ...mode, start: mode.startFor(config) }, target, ended, { config })
    },
  )
  if (result.selectionChanged) {
    return REPEAT
  }
  const { ending, waitReason, deferredReason } = result
  if (waitReason !== undefined) {
    return autoInterruption(mode, ended) ?? { kind: "busy", slug: target.slug, reason: waitReason }
  }
  if (deferredReason !== undefined) {
    deferred.add(target.slug)
    const reason = `${AUTO_MODE_NAME}: ${deferredReason}. Run /${IMPLEMENT_COMMAND_NAME} again when it can be read.`
    log(reason)
    await notify
      .notice(reason, ended)
      .catch((error: unknown) => log(`${AUTO_MODE_NAME} could not say so: ${errorMessage(error)}`))
    return REPEAT
  }
  visited.add(target.slug)
  await mode.publishAttempts(visited)
  return (await endAfter(log, root, { slug: target.slug, ending })) ?? REPEAT
}

function remainingText({
  selected,
  excluded,
}: Awaited<ReturnType<typeof unfinishedPlans>>): string {
  if (selected.length === 0) {
    return excluded ?? "no unfinished plan is left"
  }
  const pending = `these are still unfinished: ${selected.join(", ")}`
  if (excluded === undefined) {
    return pending
  }
  return `${pending}. Separately, ${excluded}`
}

function autoPlanReadFailure(log: Log, error: unknown): string {
  const cause = errorMessage(error)
  log(`${AUTO_MODE_NAME} could not read the plans: ${cause}`)
  return cause
}

function autoUnreadableNotice(runs: number, cause: string): string {
  return `${AUTO_MODE_NAME} ended after ${countOf(runs, "plan")} attempted. It could not read the plans: ${cause}. Run /${IMPLEMENT_COMMAND_NAME} again when the plans are readable.`
}

/**
 * The notice of the end of auto mode: it finished the plans it could, the plugin unloaded
 * under it, a person stopped it, a delivered plan's request holds the one place in flight, or
 * `halted` names the plan whose repair the provider rejected permanently, which ended the mode
 * before the rest.
 */
async function autoEndNotice(mode: AutoMode, end: AutoModeEnd): Promise<AutoEnding> {
  const { log, root, visited } = mode
  const runs = visited.size
  if (end.kind === "interrupted") {
    // A run the next load resumes carries auto mode on by itself; the view shows that resume.
    const resuming = autoModeResumingPlan(log, root, visited)
    return { notice: autoInterruptedNotice(runs, resuming), lasting: resuming === undefined }
  }
  if (end.kind === "stopped") {
    const notice = `${AUTO_MODE_NAME} stopped: a stop request ended it after ${countOf(runs, "plan")} attempted, and it starts no further plan. Run /${IMPLEMENT_COMMAND_NAME} to carry on with the remaining plans.`
    return { notice, lasting: false }
  }
  if (end.kind === "busy") {
    const notice = `Makina auto mode ended after ${countOf(runs, "plan")} attempted. ${end.slug} is waiting. ${end.reason.replace(trailingPeriodPattern, "")}. Run /${IMPLEMENT_COMMAND_NAME} again when it is free.`
    return { notice, lasting: true }
  }
  if (end.kind === "delivered") {
    return { notice: autoDeliveredNotice(end, countOf(runs, "plan")), lasting: true }
  }
  const remaining = await unfinishedPlans(mode).then(
    (plans) => ({ plans }),
    (error: unknown) => ({ cause: autoPlanReadFailure(log, error) }),
  )
  if (end.kind === "finished") {
    if ("cause" in remaining) {
      return { notice: autoUnreadableNotice(runs, remaining.cause), lasting: true }
    }
    const lasting = remaining.plans.selected.length > 0
    let outcome = "attempted"
    if (!lasting) {
      outcome = "implemented"
    }
    const notice = `${AUTO_MODE_NAME} finished: ${countOf(runs, "plan")} ${outcome}; ${remainingText(remaining.plans)}.`
    return { notice, lasting }
  }
  let summary: string
  if ("cause" in remaining) {
    summary = `the remaining plans could not be read: ${remaining.cause}`
  } else {
    summary = remainingText(remaining.plans)
  }
  const notice = `Makina auto mode aborted: the provider rejected the automatic repair of ${end.slug} permanently (for example an exhausted credit balance), so every other plan would fail the same way. ${countOf(runs, "plan")} attempted; ${summary}. Resolve the provider problem, then run /${IMPLEMENT_COMMAND_NAME} again.`
  return { notice, lasting: true }
}

/**
 * Whether the next plugin instance carries auto mode on: the last plan auto mode ran was
 * interrupted by the unload, so its resume marker names auto mode. An unreadable marker is
 * logged and answered as not carrying on, so the notice tells the person to run it again.
 */
function autoModeResumingPlan(
  log: Log,
  root: string,
  visited: ReadonlySet<string>,
): string | undefined {
  const last = [...visited].at(-1)
  if (last === undefined) {
    return undefined
  }
  try {
    if (readAutoResumeMarker(root, last)?.auto !== undefined) {
      return last
    }
  } catch (error) {
    log(`${AUTO_MODE_NAME} could not read the resume marker of ${last}: ${errorMessage(error)}`)
  }
  return undefined
}

/**
 * The notice of an auto mode a host plugin reload interrupted: `resuming` is the plan the next
 * load resumes before auto mode carries on, or undefined when nothing will, so the person
 * runs the command again.
 */
function autoInterruptedNotice(runs: number, resuming: string | undefined): string {
  const attempted = `Makina auto mode was interrupted by a host plugin reload after ${countOf(runs, "plan")} attempted;`
  if (resuming === undefined) {
    return `${attempted} run /${IMPLEMENT_COMMAND_NAME} again to carry on with the remaining plans.`
  }
  return `${attempted} the next load resumes ${resuming}, and auto mode then carries on with the remaining plans.`
}

function autoInterruption(mode: AutoMode, ended: AbortSignal): AutoModeEnd | undefined {
  if (mode.stop.aborted) {
    return { kind: "stopped" }
  }
  if (ended.aborted) {
    return { kind: "interrupted" }
  }
  return undefined
}

export { startAutoImplement, startAutoModeInBackground }
