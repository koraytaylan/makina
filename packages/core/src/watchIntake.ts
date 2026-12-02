/**
 * The watch's last steps: one intake step on the tracker the settings name, or the wait when there
 * is nothing to do. Intake gets the watch's control signal, so a stop interrupts the planning of an
 * item at once and leaves the item for the next watch.
 */
import { APPROVE_COMMAND_NAME } from "./commandText.ts"
import { errorMessage } from "./errorMessage.ts"
import { itemName } from "./intakeText.ts"
import type { IntakeStep } from "./intakeTypes.ts"
import { plansLeftOut } from "./modeRuns.ts"
import { plansLeftOutText } from "./sourceSelection.ts"
import { didSomething, say, type WatchSession } from "./watchSession.ts"
import type { WorkSource } from "./workSource.ts"

/** What one pass came to: the next pass at once, a wait first, or a provider that halted a run. */
type PassStep =
  | { readonly kind: "next" }
  | { readonly kind: "wait"; readonly reason: string }
  | { readonly kind: "halted"; readonly slug: string }

/** The next pass starts at once. */
const NEXT_PASS: PassStep = { kind: "next" }

/** The wait of a step that names `reason`. */
function waitFor(reason: string): PassStep {
  return { kind: "wait", reason }
}

/** What one intake step that changed something did, in words. */
function intakeDid(source: WorkSource, step: Exclude<IntakeStep, { kind: "idle" }>): string {
  const name = itemName(source.name, step.item)
  switch (step.kind) {
    case "planned":
      return `planned ${name}`
    case "blocked":
      return `recorded ${name} as blocked`
    case "closed":
      return `closed ${name}`
    default:
      return `took ${name}`
  }
}

/**
 * What an intake step means to the watch: idle, an item whose plans are not complete yet and an
 * approval that is awaited are waits; anything else changed something, so the next pass starts at
 * once. Intake says each of its own steps itself.
 */
function intakeOutcome(watch: WatchSession, source: WorkSource, step: IntakeStep): PassStep {
  if (step.kind === "idle") {
    return waitFor(`nothing to do: no plan is waiting and ${source.name} has no new item`)
  }
  const name = itemName(source.name, step.item)
  if (step.kind === "in-progress") {
    let cause = ""
    if (step.cause !== undefined) {
      cause = `; closing it failed: ${step.cause}`
    }
    return waitFor(
      `waiting for the plans of ${name} (${step.plans.join(", ")}) to complete${cause}`,
    )
  }
  if (step.kind === "awaiting-approval") {
    return waitFor(
      `waiting for a person to approve ${step.branch}, planned from ${name}, with /${APPROVE_COMMAND_NAME}`,
    )
  }
  didSomething(watch, intakeDid(source, step))
  return NEXT_PASS
}

/**
 * The wait of a watch whose source is the plan records and that found no plan to run, naming the
 * unfinished plans the plan filter leaves out, so a person never wonders why nothing runs.
 */
async function nothingWaitingReason(watch: WatchSession): Promise<string> {
  const reason = "nothing to do: no plan is waiting to be implemented"
  const filter = watch.config.planFilter
  const leftOut = plansLeftOutText(filter, await plansLeftOut(watch.root, filter))
  if (leftOut === undefined) {
    return reason
  }
  return `${reason}; ${leftOut}`
}

/**
 * One intake step on the tracker the settings name, or the wait for work when the source is the
 * plan records. A tracker that cannot be reached or a step that fails is a wait naming its cause; a
 * step a stop interrupted starts the next pass, which ends the watch.
 */
async function intakePass(watch: WatchSession): Promise<PassStep> {
  const { config, root, sessionId, log, control, ports } = watch
  let source: WorkSource | undefined
  try {
    source = await ports.source(root, config)
  } catch (error) {
    return waitFor(`could not reach the work source: ${errorMessage(error)}`)
  }
  if (source === undefined) {
    return waitFor(await nothingWaitingReason(watch))
  }
  if (control.signal.aborted) {
    return NEXT_PASS
  }
  watch.activity.now = `taking work from ${source.name}`
  try {
    const step = await ports.intake({
      root,
      config,
      source,
      plan: ports.plan,
      sessionId,
      log,
      notice: (text) => say(watch, text),
      signal: control.signal,
    })
    return intakeOutcome(watch, source, step)
  } catch (error) {
    if (control.signal.aborted) {
      return NEXT_PASS
    }
    return waitFor(`could not take work from ${source.name}: ${errorMessage(error)}`)
  }
}

export type { PassStep }
export { intakePass, NEXT_PASS }
