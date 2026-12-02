/**
 * Auto mode: a bare /makina-implement resumes the plans whose run stopped and implements
 * the remaining plans, one after another, until no unfinished plan is left.
 */

import {
  awaitUnderwayRun,
  heldPlanReasons,
  heldUnfinished,
  nothingToImplementText,
  underwayPlans,
} from "./autoModeUnderway.ts"
import { readAutoResumeMarker } from "./backgroundRun.ts"
import { IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import { compareCodeUnits } from "./compare.ts"
import { countOf } from "./countText.ts"
import { loadDashboardPlans } from "./dashboard.ts"
import { offeredForImplementation } from "./dashboardRun.ts"
import type { DashboardPlan, RunStateLabel } from "./dashboardTypes.ts"
import { type AutoModeEnd, autoDeliveredNotice, endAfter } from "./deliveredEnding.ts"
import { errorMessage } from "./errorMessage.ts"
import { INVOKING_SESSION_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { ignoreRejection } from "./noop.ts"
import { runDependencies } from "./pluginAdmission.ts"
import type { ImplementDependencies, Log, MakinaToolResult, RunEnding } from "./pluginContract.ts"
import { startImplementationRun } from "./pluginImplementTool.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { type Notifier, notifier } from "./sessionActivity.ts"

/** One plan auto mode runs: the run it resumes, or the plan it starts. */
interface AutoTarget {
  readonly slug: string
  /** Whether the plan's own run is resumed rather than started from the beginning. */
  readonly resumed: boolean
}

/** The conversation and checkout one auto mode serves. */
interface AutoModeInput {
  readonly sessionId: string
  readonly root: string
}

/** The run auto mode carries on from after a plugin reload: its plan, and how it settles. */
interface PreviousRun {
  readonly slug: string
  readonly ending: Promise<RunEnding>
}

/**
 * The run states whose plan auto mode resumes before it starts a plan with no run of its
 * own: a stopped, failed or interrupted run left work that a resume continues.
 */
const RESUMED_EXECUTIONS: ReadonlySet<RunStateLabel> = new Set(["stopped", "failed", "interrupted"])

/** The line a started auto mode answers with. */
const AUTO_MODE_TEXT =
  "Makina auto mode started: it resumes the stopped runs and implements the remaining plans, one after another, until no unfinished plan is left."

/**
 * The plans auto mode runs, in the order it runs them: the plans whose run stopped, failed
 * or was interrupted first, then the plans with no run of their own, each group in
 * plan-number order. A plan the dashboard would not offer is never run: a proposal, a
 * landed plan, a plan in review, a live or stopping run, an unverified lock, a plan behind its
 * dependencies and a plan whose own record states it completed.
 */
async function autoImplementTargets(root: string): Promise<AutoTarget[]> {
  const plans = await loadDashboardPlans(root)
  const offered = plans.filter(offeredForImplementation)
  const bySlug = (left: DashboardPlan, right: DashboardPlan): number =>
    compareCodeUnits(left.slug, right.slug)
  const resumed = offered.filter((plan) => RESUMED_EXECUTIONS.has(plan.execution)).sort(bySlug)
  const fresh = offered.filter((plan) => !RESUMED_EXECUTIONS.has(plan.execution)).sort(bySlug)
  return [...resumed, ...fresh].map((plan) => ({
    slug: plan.slug,
    resumed: RESUMED_EXECUTIONS.has(plan.execution),
  }))
}

/**
 * The plans auto mode leaves unfinished: the ones it would run next, the ones a dependency
 * keeps from starting and the ones in review, whose request awaits its merge, so a plan that
 * stayed blocked or is not merged yet is never reported as finished. A proposal is left out:
 * it awaits an approval, not an implementation.
 */
async function unfinishedPlans(root: string): Promise<string[]> {
  const plans = await loadDashboardPlans(root)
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

/**
 * Start auto mode for one conversation and answer the command's line. The work itself runs
 * detached for the plugin's lifetime: each run's report reaches the conversation as it
 * settles, and the next plan starts after it.
 */
async function startAutoImplement(
  dependencies: ImplementDependencies,
  input: AutoModeInput,
): Promise<MakinaToolResult> {
  await notifier(dependencies.api, input.sessionId).notice(
    "Auto mode: reading the plans to choose the first one to implement.",
  )
  const targets = await autoImplementTargets(input.root)
  // A run under way in this process is waited for, so it is not "nothing to implement".
  if (targets.length === 0 && (await underwayPlans(input.root)).length === 0) {
    return { content: nothingToImplementText(await heldPlanReasons(input.root)), failed: true }
  }
  startAutoModeInBackground(dependencies, input)
  return { content: AUTO_MODE_TEXT, started: true }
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
): void {
  ignoreRejection(dependencies.lifetime.hold(runAutoMode(dependencies, input, previous)))
}

/**
 * Run the plans one after another until none is left: each plan is read fresh, so a plan
 * whose dependencies land during the run becomes runnable, and a plan is run at most once,
 * so a plan that fails never keeps the mode in a loop. A plan whose automatic repair the
 * provider rejected permanently ends the mode: every plan after it would fail the same way. A
 * delivered plan ends it too: its open request is the one plan in flight.
 */
async function runAutoMode(
  dependencies: ImplementDependencies,
  input: AutoModeInput,
  previous?: PreviousRun,
): Promise<void> {
  const { log } = dependencies
  const notify = notifier(dependencies.api, input.sessionId)
  const visited = new Set<string>()
  let end: AutoModeEnd | undefined
  if (previous) {
    visited.add(previous.slug)
    end = await endAfter(log, input.root, { slug: previous.slug, ending: await previous.ending })
  }
  end ??= await runRemainingPlans(dependencies, input, notify, visited)
  const notice = await autoEndNotice(dependencies, input, visited, end)
  await notify
    .outcome(notice)
    .catch((error: unknown) =>
      log(`makina auto mode could not report its end: ${errorMessage(error)}`),
    )
}

/**
 * Run each plan that is left, in order, until none is, the provider halts the mode, or the
 * plugin unloads. Each attempt runs one plan and asks for the next one; the plans are read
 * again every time, so a plan whose dependencies land during the run becomes runnable and a
 * plan is never run twice.
 */
function runRemainingPlans(
  dependencies: ImplementDependencies,
  input: AutoModeInput,
  notify: Notifier,
  visited: Set<string>,
): Promise<AutoModeEnd> {
  const { lifetime, log } = dependencies
  return repeatSequentially(async (): Promise<AutoModeEnd | typeof REPEAT> => {
    if (lifetime.signal.aborted) {
      return { kind: "interrupted" }
    }
    const underway = await awaitUnderwayRun(log, input.root, notify, visited)
    if (underway !== undefined) {
      return (await endAfter(log, input.root, underway)) ?? REPEAT
    }
    await notifier(dependencies.api, input.sessionId).notice(
      "Auto mode: reading the plans to choose the next one to implement.",
    )
    const target = (await autoImplementTargets(input.root)).find(
      (candidate) => !visited.has(candidate.slug),
    )
    if (!target) {
      return { kind: "finished" }
    }
    visited.add(target.slug)
    await notify
      .notice(autoTargetNotice(target))
      .catch((error: unknown) =>
        log(`makina auto mode could not announce ${target.slug}: ${errorMessage(error)}`),
      )
    const ending = await runAutoTarget(dependencies, input, target, notify)
    return (await endAfter(log, input.root, { slug: target.slug, ending })) ?? REPEAT
  })
}

/**
 * Run one plan of auto mode: it resumes the plan's own run or starts it, and waits for the
 * run to settle, and answers how it ended. A start the host refuses leaves the plan
 * unfinished and is reported to the conversation with its cause, and the mode continues with
 * the next plan; a start an automatic repair takes over is awaited through that repair, since
 * the plan is not finished until the repaired run settles.
 */
async function runAutoTarget(
  dependencies: ImplementDependencies,
  input: AutoModeInput,
  target: AutoTarget,
  notify: Notifier,
): Promise<RunEnding> {
  const { api, lifetime, log, toolCalling, onTaskStage } = dependencies
  try {
    const deps = await runDependencies(
      {
        api,
        log,
        root: input.root,
        [INVOKING_SESSION_ID_KEY]: input.sessionId,
        toolCalling,
        onTaskStage,
      },
      target.slug,
    )
    const start = await startImplementationRun(
      dependencies,
      deps,
      { [SESSION_ID_FIELD]: input.sessionId, signal: lifetime.signal },
      true,
    )
    if (start.result.started !== true) {
      await reportUnstarted(dependencies, notify, target, start.result.content)
      return start.settled
    }
    return await start.settled
  } catch (error) {
    await reportUnstarted(dependencies, notify, target, errorMessage(error))
    return "unfinished"
  }
}

/** Log and tell the conversation why auto mode could not start a plan, so a refusal is never silent. */
async function reportUnstarted(
  dependencies: ImplementDependencies,
  notify: Notifier,
  target: AutoTarget,
  cause: string,
): Promise<void> {
  const reason = `could not start ${target.slug}: ${cause}`
  dependencies.log(`makina auto mode ${reason}`)
  await notify
    .notice(`Makina auto mode ${reason}`)
    .catch((error: unknown) =>
      dependencies.log(
        `makina auto mode could not report ${target.slug}'s refusal: ${errorMessage(error)}`,
      ),
    )
}

/** The notice of the plan auto mode runs next. */
function autoTargetNotice(target: AutoTarget): string {
  if (target.resumed) {
    return `Makina auto mode: resuming ${target.slug}.`
  }
  return `Makina auto mode: implementing ${target.slug}.`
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

/**
 * The notice of the end of auto mode: it finished the plans it could, the plugin unloaded
 * under it, a delivered plan's request holds the one place in flight, or `halted` names the plan whose repair the provider rejected permanently, which
 * ended the mode before the rest.
 */
async function autoEndNotice(
  dependencies: ImplementDependencies,
  input: AutoModeInput,
  visited: ReadonlySet<string>,
  end: AutoModeEnd,
): Promise<string> {
  const runs = visited.size
  if (end.kind === "interrupted") {
    return autoInterruptedNotice(runs, autoModeResumingPlan(dependencies.log, input.root, visited))
  }
  if (end.kind === "delivered") {
    return autoDeliveredNotice(end, countOf(runs, "plan"))
  }
  const remaining = await unfinishedPlans(input.root).catch((error: unknown) => {
    dependencies.log(`makina auto mode could not read the remaining plans: ${errorMessage(error)}`)
    return [] as string[]
  })
  if (end.kind === "finished") {
    return autoFinishedNotice(runs, remaining)
  }
  return `Makina auto mode aborted: the provider rejected the automatic repair of ${end.slug} permanently (for example an exhausted credit balance), so every other plan would fail the same way. ${countOf(runs, "plan")} attempted; these are still unfinished: ${remaining.join(", ")}. Resolve the provider problem, then run /${IMPLEMENT_COMMAND_NAME} again.`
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
    if (readAutoResumeMarker(root, last)?.auto === true) {
      return last
    }
  } catch (error) {
    log(`makina auto mode could not read the resume marker of ${last}: ${errorMessage(error)}`)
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

export { autoImplementTargets, startAutoImplement, startAutoModeInBackground }
