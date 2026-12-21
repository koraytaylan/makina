/**
 * Continuous mode: the watch of one repository, bound to the conversation that started it. It runs
 * detached for the plugin's lifetime, pass after pass (see `watchPass.ts`), until a person stops it,
 * the provider halts a run, the plugin unloads, or it fails outside a step. An unload keeps the
 * record that the watch is on, so the next load resumes the watch; every other end removes it.
 */
import { IMPLEMENT_COMMAND_NAME, WATCH_COMMAND_TEXT } from "./commandText.ts"
import { countOf } from "./countText.ts"
import { errorMessage } from "./errorMessage.ts"
import { intakeStep } from "./intake.ts"
import { journalFailure } from "./journal.ts"
import type { ModeControl } from "./modeAttempts.ts"
import {
  removeWatchRecord,
  resumeWatchControl,
  startWatchControl,
  type WatchStart,
  writeWatchRecord,
} from "./modeControl.ts"
import { LeftPlanNotices } from "./modeNotices.ts"
import { personStop, planStart } from "./modeRuns.ts"
import { ignoreRejection } from "./noop.ts"
import type { ImplementDependencies, PluginWorkflows } from "./pluginContract.ts"
import { abortableDelay } from "./pluginLifetime.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { workSourceOf } from "./services.ts"
import type { FactoryConfig } from "./types.ts"
import { removeWatchActivity } from "./watchActivityRecord.ts"
import { linkedRequestLook } from "./watchLinked.ts"
import { watchStep } from "./watchPass.ts"
import {
  doingNow,
  noteActivity,
  type PassStep,
  runName,
  sayOnce,
  WAIT_SUBJECT,
  type WatchHost,
  type WatchPorts,
  type WatchSession,
  watchActivities,
} from "./watchSession.ts"

/** Milliseconds in one second of `[watch] poll_seconds`. */
const MILLISECONDS_PER_SECOND = 1000

/**
 * How a watch ended: a person stopped it, the plugin unloaded, the provider halted `slug`, or it
 * failed on `cause` outside a step, where no wait could take the failure.
 */
type WatchEnd =
  | { readonly kind: "stopped" }
  | { readonly kind: "ended"; readonly notice: string }
  | { readonly kind: "unloaded" }
  | { readonly kind: "halted"; readonly slug: string }
  | { readonly kind: "failed"; readonly cause: string }

/** The workflows a watch drives: runs, and the reading of an item that intake starts. */
type WatchWorkflows = ImplementDependencies & Pick<PluginWorkflows, "planning">

/** The watch's ports in a plugin instance: its runs, intake, reading, tracker and poll interval. */
function watchPorts(
  workflows: WatchWorkflows,
  input: Pick<WatchStart, "sessionId" | "root">,
): WatchPorts {
  return {
    start: planStart(workflows, input),
    lookLinked: linkedRequestLook(workflows, input),
    intake: intakeStep,
    read: (request) => workflows.planning.readItem(request),
    source: (root, config, scopedTracker) =>
      scopedTracker?.connect() ?? workSourceOf({ root, config }),
    pollMs: (config) => config.watchPollSeconds * MILLISECONDS_PER_SECOND,
  }
}

function registerWatch(
  host: WatchHost,
  start: WatchStart,
  mode: "start" | "resume",
): Promise<ModeControl | undefined> {
  const { log, lifetime } = host
  const name = runName(start.item)
  const options = {
    pollIntervalMs: host.ports.controlPollMs,
    onCleanupFailure: (step: string, error: unknown) =>
      log(`${name} could not ${step}: ${errorMessage(error)}`),
  }
  if (mode === "resume") {
    return resumeWatchControl(start, lifetime.signal, options)
  }
  return startWatchControl(start.root, lifetime.signal, options)
}

/**
 * Register the watch of `start.root`'s repository, record that it is on, and run it detached for
 * the plugin's lifetime, reporting to `start.sessionId`. A resume whose saved record is no longer
 * current starts nothing and returns false.
 * @throws {Error} A refusal when a watch of the repository is already registered, or the failure
 * to register it or to write its record; nothing is left registered then.
 */
async function beginWatch(
  host: WatchHost,
  start: WatchStart,
  config: FactoryConfig,
  mode: "start" | "resume" = "start",
): Promise<boolean> {
  const { log, lifetime } = host
  const control = await registerWatch(host, start, mode)
  if (control === undefined) {
    return false
  }
  const name = runName(start.item)
  try {
    if (mode === "start") {
      await writeWatchRecord(start.root, start)
    }
  } catch (error) {
    await control.dispose()
    throw error
  }
  const activity = {
    sessionId: start.sessionId,
    startedAt: start.startedAt,
    now: "starting",
    ...(start.item !== undefined && { item: start.item }),
  }
  watchActivities().set(start.root, activity)
  noteActivity({ root: start.root, activity, log })
  const history = Object.entries(start.history ?? {})
  const attempted = new Set(history.map(([slug]) => slug))
  const rounds = new Map(history.filter((entry): entry is [string, string] => entry[1] !== null))
  const watch: WatchSession = {
    ...host,
    ...start,
    name,
    control,
    mode: {
      name,
      root: start.root,
      log,
      notify: host.notify,
      start: host.ports.start,
      stop: personStop(control.signal, lifetime.signal),
      runStopSource: "watch",
    },
    planPoll: {},
    attempted,
    deferredStarts: new Map(),
    saveHistory: () =>
      writeWatchRecord(start.root, {
        ...start,
        history: Object.fromEntries([...attempted].map((slug) => [slug, rounds.get(slug) ?? null])),
      }),
    unstarted: new Map(history.map(([slug]) => [slug, undefined])),
    rounds,
    requestRetries: new Map(),
    said: new Map<string, string>(),
    leftNotices: new LeftPlanNotices({ ...host, name }, control.signal, true),
    activity,
    config,
  }
  ignoreRejection(lifetime.hold(runWatch(watch)))
  return true
}

/** How the watch ends now, or undefined while it goes on: a person's stop wins over an unload. */
function endNow(watch: WatchSession): WatchEnd | undefined {
  if (watch.mode.stop.aborted) {
    return { kind: "stopped" }
  }
  if (watch.control.signal.aborted) {
    return { kind: "unloaded" }
  }
  return undefined
}

/**
 * Notice delivery counts toward the displayed wait. A clock rollback can cost at most one
 * poll interval. `keyed` names the tracker item by key alone.
 */
async function waitPoll(
  watch: WatchSession,
  step: Extract<PassStep, { kind: "wait" | "scan" }>,
): Promise<void> {
  if (watch.control.signal.aborted) {
    return
  }
  const { reason } = step
  const keyed = ("keyed" in step && step.keyed) || reason
  const seconds = watch.config.watchPollSeconds
  // Keep the wait reason in the final report even if the clock fails.
  watch.activity.now = reason
  watch.activity.nextLookAt = undefined
  watch.activity.keyedNow = { said: reason, keyed }
  const delay = watch.ports.pollMs(watch.config)
  let lookAt = Date.now() + delay
  let notice = `${watch.name}: ${reason}; it looks again every ${seconds} s.`
  if (step.kind === "wait" && step.intakeAt !== undefined) {
    lookAt = step.intakeAt
    notice = `${watch.name}: ${reason}.`
  }
  doingNow(watch, reason, { keyed, lookAt })
  if (step.kind === "wait") {
    await sayOnce(watch, WAIT_SUBJECT, notice)
  }
  await abortableDelay(Math.min(delay, Math.max(0, lookAt - Date.now())), watch.control.signal)
}

/** One pass: its step, then the wait a step that found nothing to do or failed asks for. */
async function watchPass(watch: WatchSession): Promise<WatchEnd | typeof REPEAT> {
  const ended = endNow(watch)
  if (ended !== undefined) {
    return ended
  }
  const step = await watchStep(watch)
  await watch.control.publishAttempts(watch.attempted)
  if (step.kind === "halted" || step.kind === "ended") {
    return step
  }
  if ("retryAt" in step) {
    const delay = Math.min(watch.ports.pollMs(watch.config), Math.max(0, step.retryAt - Date.now()))
    watch.said.delete(WAIT_SUBJECT)
    doingNow(watch, step.reason, { keyed: step.keyed, lookAt: step.retryAt })
    await abortableDelay(delay, watch.control.signal)
    watch.deferredStarts.clear()
  } else if (step.kind === "wait" || step.kind === "scan") {
    await waitPoll(watch, step)
    watch.deferredStarts.clear()
  }
  return REPEAT
}

/**
 * Run the watch pass after pass until it ends, then end it; its control is released on every way
 * out. A failure outside a step ends the watch as failed, never as an unload, so the record of a
 * watch that cannot run is not kept for the next load.
 */
async function runWatch(watch: WatchSession): Promise<void> {
  let end: WatchEnd
  try {
    end = await repeatSequentially(() => watchPass(watch))
  } catch (error) {
    journalFailure("watch", error)
    const cause = errorMessage(error)
    watch.log(`${watch.name} ended on an unexpected failure: ${cause}`)
    if (watch.mode.stop.aborted) {
      end = { kind: "stopped" }
    } else {
      end = { kind: "failed", cause }
    }
  }
  await finishWatch(watch, end)
}

/**
 * End the watch: a stop, a halt or a failure turns it off by removing its record, an unload keeps
 * the record for the next load; the control is released and the conversation told what the watch
 * was doing. No step here rejects (a control's dispose always resolves), so the end is always
 * reported.
 */
async function finishWatch(watch: WatchSession, end: WatchEnd): Promise<void> {
  const { log, root, activity } = watch
  if (watchActivities().get(root) === activity) {
    watchActivities().delete(root)
  }
  await removeWatchActivity(root).catch((error: unknown) =>
    log(`${watch.name} could not remove what it kept of its steps: ${errorMessage(error)}`),
  )
  if (end.kind !== "unloaded") {
    await removeWatchRecord(root).catch((error: unknown) =>
      log(`${watch.name} could not remove its record: ${errorMessage(error)}`),
    )
  }
  await watch.control.dispose()
  await watch.leftNotices.close()
  await watch.notify
    .outcome(endNotice(watch, end))
    .catch((error: unknown) =>
      log(`${watch.name} could not report its end: ${errorMessage(error)}`),
    )
}

/** The command that starts a run again: `/makina-watch`, or `/makina-implement <item>` for a run scoped to one item. */
function restartCommand(watch: WatchSession): string {
  if (watch.item !== undefined) {
    return `/${IMPLEMENT_COMMAND_NAME} ${watch.item}`
  }
  return `/${WATCH_COMMAND_TEXT.name}`
}

/** The one notice a watch ends with, naming what it was doing. */
function endNotice(watch: WatchSession, end: WatchEnd): string {
  const doing = watch.activity.now
  const attempted = countOf(watch.attempted.size, "plan")
  const { name } = watch
  if (end.kind === "ended") {
    return end.notice
  }
  if (end.kind === "stopped") {
    return `${name} stopped after ${attempted} attempted; it will not resume. When stopped: ${doing}. ${restartCommand(watch)} starts it again.`
  }
  if (end.kind === "unloaded") {
    return `${name} was interrupted by a host plugin reload; the next load resumes it in this conversation. When interrupted: ${doing}.`
  }
  if (end.kind === "failed") {
    return `${name} ended on an unexpected failure: ${end.cause}. It is off; ${restartCommand(watch)} starts it again. When it failed: ${doing}.`
  }
  return `${name} ended: the provider rejected the automatic repair of ${end.slug} permanently (for example an exhausted credit balance), so every other plan would fail the same way. Resolve the provider problem, then run ${restartCommand(watch)} or /${IMPLEMENT_COMMAND_NAME} again.`
}

export type { WatchWorkflows }
export { beginWatch, watchPorts }
