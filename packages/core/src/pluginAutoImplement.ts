/**
 * Auto mode: a bare /makina-implement resumes the plans whose run stopped and implements
 * the remaining plans, one after another, until no unfinished plan is left.
 */

import {
  awaitUnderwayRun,
  heldPlanReasons,
  heldUnfinished,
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
import { offeredForImplementation } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { type AutoModeEnd, autoDeliveredNotice, endAfter } from "./deliveredEnding.ts"
import { errorMessage } from "./errorMessage.ts"
import { journalFailure } from "./journal.ts"
import type { ModeControl } from "./modeAttempts.ts"
import { autoModeKeptOut, startAutoModeControl } from "./modeControl.ts"
import {
  type AutoTarget,
  autoImplementTargets,
  type ModeRun,
  nextTarget,
  personStop,
  planStart,
  plansLeftForPerson,
  plansLeftOut,
  runModeTarget,
  targetNotice,
  tellLeftPlans,
} from "./modeRuns.ts"
import { ignoreRejection } from "./noop.ts"
import { trailingPeriodPattern } from "./patterns.ts"
import type { ImplementDependencies, Log, MakinaToolResult, RunEnding } from "./pluginContract.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { notifier } from "./sessionActivity.ts"
import { plansLeftOutText } from "./sourceSelection.ts"
import type { PlanFilter } from "./types.ts"

/** The conversation and checkout one auto mode serves, and the plans it chooses from. */
interface AutoModeInput {
  readonly sessionId: string
  readonly root: string
  readonly planPoll?: DashboardPlanPoll
  /** The settings' plan filter: auto mode starts and resumes only the plans it selects. */
  readonly planFilter?: PlanFilter
}

/** Auto mode as the plans it runs see it, with the plan filter it chooses them by. */
type AutoMode = ModeRun &
  Pick<ModeControl, "publishAttempts"> &
  Pick<AutoModeInput, "planFilter"> & {
    readonly visited: Set<string>
    readonly planPoll: DashboardPlanPoll
  }

/** The run auto mode carries on from after a plugin reload: its plan, and how it settles. */
interface PreviousRun {
  readonly visited: ReadonlySet<string>
  readonly slug: string
  readonly ending: Promise<RunEnding>
}

/** Auto mode's name at the start of its notices. */
const AUTO_MODE_NAME = "Makina auto mode"

/** The line a started auto mode answers with. */
const AUTO_MODE_TEXT =
  "Makina auto mode started: it resumes the stopped runs and implements the remaining plans, one after another, until no unfinished plan is left."

class AutoPlanReadError extends Error {}

async function readAutoPlans(root: string, poll: DashboardPlanPoll): Promise<DashboardPlan[]> {
  try {
    return await loadDashboardPlans(root, "schedule", poll)
  } catch (error) {
    throw new AutoPlanReadError(errorMessage(error), { cause: error })
  }
}

/**
 * The plans auto mode leaves unfinished: the ones it would run next, the ones a dependency
 * keeps from starting and the ones in review, whose request awaits its merge, so a plan that
 * stayed blocked or is not merged yet is never reported as finished. A proposal is left out:
 * it awaits an approval, not an implementation.
 */
async function unfinishedPlans({ root, planPoll }: AutoMode): Promise<string[]> {
  const plans = await readAutoPlans(root, planPoll)
  return plans
    .filter((plan) => !plan.staged && plan.execution !== "complete")
    .filter(
      (plan) =>
        offeredForImplementation(plan) ||
        plan.dependencyBlockers !== undefined ||
        heldUnfinished(plan),
    )
    .map((plan) => plan.slug)
    .sort(compareCodeUnits)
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
  await notifier(dependencies.api, input.sessionId).notice(
    "Auto mode: reading the plans to choose the first one to implement.",
    dependencies.lifetime.signal,
  )
  const { planFilter } = await loadFactoryConfig(input.root)
  const acquired = await acquireAutoControl(dependencies, input.root)
  if ("refusal" in acquired) {
    return acquired.refusal
  }
  const { control } = acquired
  let started = false
  try {
    const planPoll: DashboardPlanPoll = {}
    const plans = await readAutoPlans(input.root, planPoll)
    const targets = await autoImplementTargets(input.root, planFilter, plans)
    // A run under way in this process is waited for, so it is not "nothing to implement".
    if (targets.length === 0 && (await underwayPlans(input.root, plans)).length === 0) {
      return { content: await nothingStartedText(input.root, planFilter, plans), failed: true }
    }
    startAutoModeInBackground(dependencies, { ...input, planFilter, planPoll }, undefined, control)
    started = true
    return { content: AUTO_MODE_TEXT, started: true }
  } catch (error) {
    if (!(error instanceof AutoPlanReadError)) {
      throw error
    }
    const cause = autoPlanReadFailure(dependencies.log, error)
    return {
      content: `${AUTO_MODE_NAME} refused: could not read the plans: ${cause}`,
      failed: true,
    }
  } finally {
    if (!started) {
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
  held.push(...(await plansLeftForPerson(root, filter, undefined, plans)).map((p) => p.reason))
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
  control?: ModeControl,
): void {
  ignoreRejection(dependencies.lifetime.hold(runAutoMode(dependencies, input, previous, control)))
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
  preacquiredControl?: ModeControl,
): Promise<void> {
  const { log, lifetime } = dependencies
  const notify = notifier(dependencies.api, input.sessionId)
  const say = (text: string): Promise<void> =>
    notify
      .outcome(text)
      .catch((error: unknown) =>
        log(`${AUTO_MODE_NAME} could not report its end: ${errorMessage(error)}`),
      )
  let control = preacquiredControl
  if (control === undefined) {
    const acquired = await acquireAutoControl(dependencies, input.root)
    if ("refusal" in acquired) {
      await say(acquired.refusal.content)
      return
    }
    ;({ control } = acquired)
  }
  let outcome: string
  try {
    const visited = new Set(previous?.visited)
    const mode: AutoMode = {
      visited,
      publishAttempts: control.publishAttempts,
      name: AUTO_MODE_NAME,
      root: input.root,
      log,
      notify,
      start: planStart(dependencies, input, visited),
      stop: personStop(control.signal, lifetime.signal),
      planFilter: input.planFilter,
      planPoll: input.planPoll ?? {},
    }
    outcome = await autoModeEnding(mode, control.signal, previous)
  } finally {
    await control.dispose()
  }
  await say(outcome)
}

/** Run auto mode to its end and answer the notice it ends with. */
async function autoModeEnding(
  mode: AutoMode,
  ended: AbortSignal,
  previous: PreviousRun | undefined,
): Promise<string> {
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
      if (!(error instanceof AutoPlanReadError)) {
        throw error
      }
      const cause = autoPlanReadFailure(mode.log, error)
      end = autoInterruption(mode, ended)
      if (end === undefined) {
        return autoUnreadableNotice(visited.size, cause)
      }
    }
  }
  return autoEndNotice(mode, end)
}

/** A lock with no local settlement to await ends auto mode without spending the next attempt. */
async function nextAutoTarget(
  mode: AutoMode,
  plans: readonly DashboardPlan[],
): Promise<AutoTarget | AutoModeEnd> {
  const target = await nextTarget(mode.root, mode.visited, mode.planFilter, { plans })
  if (!target) {
    return { kind: "finished" }
  }
  const reason = underwayReason(plans)
  if (reason !== undefined) {
    return { kind: "busy", slug: target.slug, reason }
  }
  return target
}

/**
 * Run each plan that is left, in order, until none is, the provider halts the mode, a person stops
 * it or the plugin unloads. Each attempt runs one plan and asks for the next one; the plans are
 * read again every time, so a plan whose dependencies land during the run becomes runnable, and a
 * plan is run at most once, so a plan that fails never keeps the mode in a loop. A plan left for a
 * person is named once and never run. `ended` is the mode's control: aborted by a stop or an
 * unload, it starts nothing further.
 */
function runRemainingPlans(
  mode: AutoMode,
  ended: AbortSignal,
  visited: Set<string>,
): Promise<AutoModeEnd> {
  const { log, root, notify } = mode
  const told = new Set<string>()
  return repeatSequentially(async (): Promise<AutoModeEnd | typeof REPEAT> => {
    const interruption = autoInterruption(mode, ended)
    if (interruption) {
      return interruption
    }
    const read = plansForPass(() => readAutoPlans(root, mode.planPoll))
    const underway = await awaitUnderwayRun(root, visited, { ...mode, signal: ended }, read)
    if (underway !== undefined) {
      await mode.publishAttempts(visited)
      return (await endAfter(log, root, underway)) ?? REPEAT
    }
    if (ended.aborted) {
      return REPEAT
    }
    await notify
      .notice("Auto mode: reading the plans to choose the next one to implement.", ended)
      .catch((error: unknown) => log(`${AUTO_MODE_NAME} could not say so: ${errorMessage(error)}`))
    const plans = await read()
    await tellLeftPlans(root, { filter: mode.planFilter, plans }, told, (reason) =>
      notify
        .notice(`${AUTO_MODE_NAME}: ${reason}.`, ended)
        .catch((error: unknown) =>
          log(`${AUTO_MODE_NAME} could not say so: ${errorMessage(error)}`),
        ),
    )
    const target = await nextAutoTarget(mode, plans)
    if (ended.aborted) {
      return REPEAT
    }
    if ("kind" in target) {
      return target
    }
    await notify
      .notice(targetNotice(AUTO_MODE_NAME, target), ended)
      .catch((error: unknown) =>
        log(`${AUTO_MODE_NAME} could not announce ${target.slug}: ${errorMessage(error)}`),
      )
    const { ending, waitReason } = await runModeTarget(mode, target, ended)
    if (waitReason !== undefined) {
      return (
        autoInterruption(mode, ended) ?? { kind: "busy", slug: target.slug, reason: waitReason }
      )
    }
    visited.add(target.slug)
    await mode.publishAttempts(visited)
    return (await endAfter(log, root, { slug: target.slug, ending })) ?? REPEAT
  })
}

/**
 * The notice of the end of auto mode: how many plans it ran, and the plans that are still
 * waiting, so a plan that failed or stayed blocked is never reported as finished.
 */
function autoFinishedNotice(runs: number, remaining: readonly string[]): string {
  if (remaining.length === 0) {
    return `Makina auto mode finished: ${countOf(runs, "plan")} implemented; no unfinished plan is left.`
  }
  return `Makina auto mode finished: ${countOf(runs, "plan")} attempted; these are still unfinished: ${remaining.join(", ")}.`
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
async function autoEndNotice(mode: AutoMode, end: AutoModeEnd): Promise<string> {
  const { log, root, visited } = mode
  const runs = visited.size
  if (end.kind === "interrupted") {
    return autoInterruptedNotice(runs, autoModeResumingPlan(log, root, visited))
  }
  if (end.kind === "stopped") {
    return `${AUTO_MODE_NAME} stopped: a stop request ended it after ${countOf(runs, "plan")} attempted, and it starts no further plan. Run /${IMPLEMENT_COMMAND_NAME} to carry on with the remaining plans.`
  }
  if (end.kind === "busy") {
    return `Makina auto mode ended after ${countOf(runs, "plan")} attempted. ${end.slug} is waiting. ${end.reason.replace(trailingPeriodPattern, "")}. Run /${IMPLEMENT_COMMAND_NAME} again when it is free.`
  }
  if (end.kind === "delivered") {
    return autoDeliveredNotice(end, countOf(runs, "plan"))
  }
  const remaining = await unfinishedPlans(mode).then(
    (plans) => ({ plans }),
    (error: unknown) => ({ cause: autoPlanReadFailure(log, error) }),
  )
  if (end.kind === "finished") {
    if ("cause" in remaining) {
      return autoUnreadableNotice(runs, remaining.cause)
    }
    return autoFinishedNotice(runs, remaining.plans)
  }
  let summary: string
  if ("cause" in remaining) {
    summary = `the remaining plans could not be read: ${remaining.cause}`
  } else {
    summary = `these are still unfinished: ${remaining.plans.join(", ")}`
  }
  return `Makina auto mode aborted: the provider rejected the automatic repair of ${end.slug} permanently (for example an exhausted credit balance), so every other plan would fail the same way. ${countOf(runs, "plan")} attempted; ${summary}. Resolve the provider problem, then run /${IMPLEMENT_COMMAND_NAME} again.`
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
