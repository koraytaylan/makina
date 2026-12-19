/**
 * The watch's last steps: one intake step on the tracker the settings name, or the wait when there
 * is nothing to do. Intake gets the watch's control signal, so a stop interrupts the reading of an
 * item at once and leaves the item for the next watch.
 */
import { heldPlanReason } from "./autoModeUnderway.ts"
import { APPROVE_COMMAND_NAME, IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { printableStart } from "./excerpt.ts"
import { intakeRetryTime, itemKeyName, itemName, TRACKER_STATE_UNCHANGED } from "./intakeText.ts"
import type { IntakeInputs, IntakeStep } from "./intakeTypes.ts"
import { plansLeftOut } from "./modeRuns.ts"
import type { ResolvedTracker } from "./services.ts"
import { planSelected } from "./sourceFilter.ts"
import { plansLeftOutText } from "./sourceSelection.ts"
import { MAX_WATCH_STEP_CHARACTERS } from "./watchActivityRecord.ts"
import { didSomething, doingNow, say, type WatchSession } from "./watchSession.ts"
import type { WorkSource } from "./workSource.ts"

/**
 * What one pass came to: the next pass at once, a wait first, the end of a run scoped to one item
 * with the notice it ends on, or a provider that halted a run. A wait that names a tracker item by
 * its title carries `keyed`, the same reason with the item named by key alone.
 */
type PassStep =
  | { readonly kind: "next" }
  | { readonly kind: "ended"; readonly notice: string }
  | { readonly kind: "wait"; readonly reason: string; readonly keyed?: string }
  | { readonly kind: "scan"; readonly reason: string }
  | { readonly kind: "halted"; readonly slug: string }

/** The next pass starts at once. */
const NEXT_PASS: PassStep = { kind: "next" }

/** The wait of a step that names `reason`. */
function waitFor(reason: string): Extract<PassStep, { kind: "wait" }> {
  return { kind: "wait", reason }
}

/** A step of intake that changed something. */
type ChangingStep = Extract<IntakeStep, { kind: "planned" | "blocked" | "closed" | "completed" }>

/** A step of intake that waits: for an item's plan to complete, or for a person's approval. */
type WaitingStep = Extract<IntakeStep, { kind: "in-progress" | "awaiting-approval" }>

/** The cause an approval in code was refused for, as a sentence ending a notice; nothing when there was none. */
function refusalSuffix(cause: string | undefined): string {
  if (cause === undefined) {
    return ""
  }
  return ` Approval in code was refused: ${cause}.`
}

/** How a run scoped to one item ends, from the step that found nothing more for it to do; undefined while it goes on. */
function itemEnding(
  step: IntakeStep,
  watch: WatchSession,
  key: string,
  plans: readonly DashboardPlan[],
): PassStep | undefined {
  const { name } = watch
  switch (step.kind) {
    case "idle":
      return {
        kind: "ended",
        notice: `${name} found nothing to do for item ${key} under the current tracker settings.`,
      }
    case "closed":
      return {
        kind: "ended",
        notice: `${name} finished: every plan of it is complete, and it is closed on the tracker.${step.warning ?? ""}`,
      }
    case "completed":
      return {
        kind: "ended",
        notice: `${name} finished: every plan of it is complete. ${TRACKER_STATE_UNCHANGED}.${step.warning ?? ""}`,
      }
    case "blocked":
      return {
        kind: "ended",
        notice: `${name} stopped: it is blocked: ${step.cause}. /${IMPLEMENT_COMMAND_NAME} ${key} asks for it again.`,
      }
    case "awaiting-approval":
      return {
        kind: "ended",
        notice: `${name} read it and waits for a person: approve ${step.branch} with /${APPROVE_COMMAND_NAME}, then run /${IMPLEMENT_COMMAND_NAME} ${key} again to implement it.${refusalSuffix(step.cause)}`,
      }
    case "in-progress": {
      if (step.cause !== undefined) {
        return undefined
      }
      const deferred = plans.find(
        (plan) =>
          step.plans.includes(plan.slug) &&
          watch.deferredStarts.has(plan.slug) &&
          planSelected(watch.config.planFilter, plan),
      )
      if (deferred !== undefined) {
        return deferredWait(watch, deferred.slug)
      }
      return {
        kind: "ended",
        notice: `${name} ended with work left: its plans (${step.plans.join(", ")}) are not all complete, and none can start now. Repair or resume what failed, then run /${IMPLEMENT_COMMAND_NAME} ${key} again.`,
      }
    }
    default:
      return undefined
  }
}

/** What one intake step that changed something did, in words that name its item as `name`. */
function intakeDid(step: ChangingStep, name: string): string {
  switch (step.kind) {
    case "planned":
      return `read and approved ${name}`
    case "blocked":
      return `recorded ${name} as blocked`
    case "completed":
      return `completed ${name} without a tracker transition${step.warning ?? ""}`
    default:
      return `closed ${name}${step.warning ?? ""}`
  }
}

/** Why an intake step waits, in words that name its item as `name`. */
function intakeWait(step: WaitingStep, name: string): string {
  if (step.kind === "awaiting-approval") {
    if (step.cause !== undefined) {
      return `waiting to retry approval of ${step.branch}, read from ${name}`
    }
    return `waiting for a person to approve ${step.branch}, read from ${name}, with /${APPROVE_COMMAND_NAME}`
  }
  if (step.cause !== undefined) {
    return `waiting to retry closing ${name}`
  }
  return `waiting for the plans of ${name} (${step.plans.join(", ")}) to complete`
}

/**
 * What an intake step means to the watch: a partial scan, idle queue, deferred item, unfinished plans and a
 * pending approval are waits; anything else changed something, so the next pass starts at
 * once. Intake says each of its own steps itself. Each text is built twice: with the item's title
 * for a person, and with its key alone for a status a model reads.
 */
function intakeOutcome(
  watch: WatchSession,
  source: WorkSource,
  step: IntakeStep,
  plans: readonly DashboardPlan[],
): PassStep {
  if (watch.item !== undefined) {
    const ended = itemEnding(step, watch, watch.item, plans)
    if (ended !== undefined) {
      return ended
    }
  }
  if (step.kind === "scanning") {
    const reason = `more ${source.name} items remain to check from page ${step.page}`
    return { kind: "scan", reason }
  }
  if (step.kind === "idle") {
    return (
      planWait(watch, plans) ??
      waitFor(`nothing to do: no plan is waiting and ${source.name} has no new item`)
    )
  }
  if (step.kind === "deferred") {
    return waitFor(
      `${itemKeyName(source.name, step.item)} deferred, ${intakeRetryTime(step.retry)}`,
    )
  }
  const name = itemName(source.name, step.item)
  const keyedName = itemKeyName(source.name, step.item)
  if (step.kind === "in-progress" && step.cause === undefined) {
    const blocked = planWait(
      watch,
      plans.filter((plan) => step.plans.includes(plan.slug)),
    )
    if (blocked) {
      return blocked
    }
  }
  if (step.kind === "in-progress" || step.kind === "awaiting-approval") {
    return { kind: "wait", reason: intakeWait(step, name), keyed: intakeWait(step, keyedName) }
  }
  didSomething(watch, intakeDid(step, name), intakeDid(step, keyedName))
  return NEXT_PASS
}

function deferredWait(watch: WatchSession, slug: string): Extract<PassStep, { kind: "wait" }> {
  const keyed = `waiting to retry reading the plan files of ${slug}`
  return { kind: "wait", reason: watch.deferredStarts.get(slug) ?? keyed, keyed }
}

/** The dashboard lists newest first. Show one actionable blocker, oldest selected plan first. */
function planWait(
  watch: WatchSession,
  plans: readonly DashboardPlan[],
): Extract<PassStep, { kind: "wait" }> | undefined {
  const selected = plans.filter(
    (plan) => plan.execution !== "complete" && planSelected(watch.config.planFilter, plan),
  )
  for (const plan of selected.reverse()) {
    const reason = heldPlanReason(plan)
    if (reason !== undefined) {
      return waitFor(printableStart(reason, MAX_WATCH_STEP_CHARACTERS))
    }
    if (watch.deferredStarts.has(plan.slug)) {
      return deferredWait(watch, plan.slug)
    }
    if (
      plan.execution === "not started" &&
      plan.status !== "completed" &&
      watch.unstarted.has(plan.slug)
    ) {
      const cause = watch.unstarted.get(plan.slug)
      const keyed = `The watch already tried ${plan.slug}. Run /${IMPLEMENT_COMMAND_NAME} ${plan.slug} to try again`
      if (cause) {
        return {
          kind: "wait",
          keyed,
          reason: printableStart(`${keyed}. Last attempt: ${cause}`, MAX_WATCH_STEP_CHARACTERS),
        }
      }
      return waitFor(keyed)
    }
    if (
      plan.execution === "stopped" ||
      plan.execution === "failed" ||
      plan.execution === "interrupted"
    ) {
      return waitFor(
        `${plan.slug} is ${plan.execution} and needs your decision. Run /${IMPLEMENT_COMMAND_NAME} ${plan.slug} to continue`,
      )
    }
  }
}

async function planSourceWait(
  watch: WatchSession,
  preloaded: readonly DashboardPlan[],
): Promise<PassStep> {
  const wait =
    planWait(watch, preloaded) ?? waitFor("nothing to do: no plan is waiting to be implemented")
  const filter = watch.config.planFilter
  const leftOut = plansLeftOutText(filter, await plansLeftOut(watch.root, filter, preloaded))
  if (leftOut === undefined) {
    return wait
  }
  return {
    ...wait,
    reason: `${wait.reason}; ${leftOut}`,
    ...(wait.keyed && { keyed: `${wait.keyed}; ${leftOut}` }),
  }
}

/**
 * One intake step, with the same tracker resolution the pass checked for a scoped run, or the
 * wait for work when the source is the plan records. A tracker that cannot be reached or a step
 * that fails is a wait naming its cause; a step a stop interrupted starts the next pass, which
 * ends the watch.
 */
async function intakePass(
  watch: WatchSession,
  preloaded: readonly DashboardPlan[],
  scopedTracker?: ResolvedTracker,
): Promise<PassStep> {
  const { config, root, sessionId, log, control, ports } = watch
  let source: WorkSource | undefined
  try {
    source = await ports.source(root, config, scopedTracker)
  } catch (error) {
    return waitFor(`could not reach the work source: ${errorMessage(error)}`)
  }
  if (source === undefined) {
    return await planSourceWait(watch, preloaded)
  }
  if (control.signal.aborted) {
    return NEXT_PASS
  }
  doingNow(watch, `taking work from ${source.name}`)
  let scope: Pick<IntakeInputs, "only" | "skipInProgress" | "retryClose">
  if (watch.item === undefined) {
    scope = { skipInProgress: true, retryClose: watch.retryClose ?? "last" }
  } else {
    scope = { only: watch.item, retryClose: watch.retryClose ?? "first" }
  }
  watch.retryClose = "first"
  try {
    const step = await ports.intake({
      root,
      config,
      source,
      read: ports.read,
      sessionId,
      log,
      notice: async (text) => {
        await say(watch, text)
      },
      signal: control.signal,
      ...scope,
    })
    if (step.kind === "in-progress" && step.cause !== undefined) {
      watch.retryClose = "last"
    }
    return intakeOutcome(watch, source, step, preloaded)
  } catch (error) {
    if (control.signal.aborted) {
      return NEXT_PASS
    }
    return waitFor(`could not take work from ${source.name}: ${errorMessage(error)}`)
  }
}

export type { PassStep }
export { intakePass, NEXT_PASS }
