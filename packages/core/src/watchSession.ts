/**
 * One running watch: what it is given, what it remembers between passes, and how it speaks. Every
 * step a person would want to see is one notice in the invoking conversation, and nothing a person
 * already read is said again: each subject keeps the last text said about it.
 */
import type { DashboardPlanPoll } from "./dashboard.ts"
import type { DeliveryReport } from "./deliverySettle.ts"
import type { ReviewCheckpoint } from "./deliverySettlement.ts"
import { errorMessage } from "./errorMessage.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import type { IntakeInputs, IntakeStep } from "./intakeTypes.ts"
import type { ModeControl } from "./modeAttempts.ts"
import type { WatchScope } from "./modeControl.ts"
import type { LeftPlanNotices } from "./modeNotices.ts"
import type { ModeRun, PlanStart } from "./modeRuns.ts"
import type { Log } from "./pluginContract.ts"
import type { PluginLifetime } from "./pluginLifetime.ts"
import type { ResolvedTracker } from "./services.ts"
import type { Notifier } from "./sessionActivity.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
import type { FactoryConfig } from "./types.ts"
import { saveWatchActivity } from "./watchActivityRecord.ts"
import { WATCH_NAME } from "./watchNames.ts"
import type { WorkSource } from "./workSource.ts"

/**
 * What one pass came to: the next pass at once, a wait first, the end of a run scoped to one item
 * with the notice it ends on, or a provider that halted a run. A wait that names a tracker item by
 * its title carries `keyed`, the same reason with the item named by key alone.
 */
type PassStep =
  | { readonly kind: "next" }
  | {
      readonly kind: "ended"
      readonly notice: string
      /** The run did what it was asked, so nothing of it stays on the view. */
      readonly done?: true
    }
  | {
      readonly kind: "wait"
      readonly reason: string
      readonly keyed?: string
      readonly intakeAt?: number
      /** The pass could not do something: the view shows the reason until a pass does without one. */
      readonly trouble?: true
      /** What the view says of the failure, where it says more than the reason does. */
      readonly detail?: string
    }
  | { readonly kind: "scan"; readonly reason: string }
  | { readonly kind: "halted"; readonly slug: string }

/** The next pass starts at once. */
const NEXT_PASS: PassStep = { kind: "next" }

/** The wait of a step that names `reason`. */
function waitFor(reason: string): Extract<PassStep, { kind: "wait" }> {
  return { kind: "wait", reason }
}

/** The wait of a step that failed for `reason`. */
function troubleFor(reason: string): Extract<PassStep, { kind: "wait" }> {
  return { kind: "wait", reason, trouble: true }
}

function intakeFailure(watch: WatchSession, what: string, error: unknown): PassStep {
  const reason = `${what}: ${errorMessage(error)}`
  const at = HttpRequestError.retryTime(error)
  if (at !== undefined && at > Date.now() + watch.ports.pollMs(watch.config)) {
    watch.intakeRetry = { config: watch.config, reason, at }
    return { kind: "wait", reason, intakeAt: at, trouble: true }
  }
  return troubleFor(reason)
}

/** What the watch reaches outside itself; the command binds the real ones (see `watchPorts`). */
interface WatchPorts {
  /** Starts one plan through the entry `/makina-implement <plan>` uses. */
  readonly start: PlanStart
  /** A linked checkout can only settle an existing review, never admit a run. */
  readonly lookLinked: (
    root: string,
    checkpoint: ReviewCheckpoint,
    signal: AbortSignal,
    config: FactoryConfig,
  ) => Promise<DeliveryReport>
  readonly intake: (inputs: IntakeInputs) => Promise<IntakeStep>
  /** The reading of one item, as intake starts it. */
  readonly read: IntakeInputs["read"]
  /** Connect to the pass's resolved tracker when scoped, or resolve from settings for an ordinary watch. */
  readonly source: (
    root: string,
    config: FactoryConfig,
    scopedTracker?: ResolvedTracker,
  ) => Promise<WorkSource | undefined>
  /** Milliseconds between two passes when a pass found nothing to do. */
  readonly pollMs: (config: FactoryConfig) => number
  /** Milliseconds between two looks for the watch's stop marker; the control's own default when absent. */
  readonly controlPollMs?: number
}

/** What a watch runs in: the plugin instance's log and lifetime, its conversation and its ports. */
interface WatchHost {
  readonly log: Log
  readonly lifetime: PluginLifetime
  readonly notify: Notifier
  readonly ports: WatchPorts
  /** Only a new item command overrides the saved delay on its first pass. */
  retryClose?: IntakeInputs["retryClose"]
}

/**
 * A step that names a tracker item, as a person reads it and as a model may: the same words with
 * the item named by its key alone, since its title is text the tracker's users wrote.
 */
interface KeyedStep {
  readonly said: string
  readonly keyed: string
}

/** What one watch in this process is doing, for `/makina-watch status`. */
interface WatchActivity {
  readonly sessionId: string
  /** When the watch was first started, in milliseconds since the epoch; kept across a reload. */
  readonly startedAt: number
  /** The one tracker item it implements, for a run scoped to an item. */
  readonly item?: string
  /** The last thing it did, once it did something. */
  last?: string
  /** What it does or waits for now. */
  now: string
  /** The keyed form of `last`, which counts only while its `said` is still `last`. */
  keyedLast?: KeyedStep
  /** The keyed form of `now`, which counts only while its `said` is still `now`. */
  keyedNow?: KeyedStep
  /** When it looks again, in milliseconds since the epoch, while it waits for that. */
  nextLookAt?: number
  /** When the step in `now` began, in milliseconds since the epoch. */
  since?: number
  /** It works on the step in `now`, rather than waiting for its next look. */
  busy?: boolean
  /** What the last pass could not do, and when it is tried again where that time is known. */
  trouble?: string
  retryAt?: number
}

/**
 * `text` as a model may read it: its keyed form while `step` still stands for it, else the text
 * itself. Every step that names a tracker item by its title must record its keyed form.
 */
function keyedStep(text: string | undefined, step: KeyedStep | undefined): string | undefined {
  if (step !== undefined && step.said === text) {
    return step.keyed
  }
  return text
}

/** One running watch and what it remembers between its passes. */
type WatchSession = WatchHost &
  WatchScope & {
    readonly sessionId: string
    readonly root: string
    /** How its notices begin: the watch's name, or the name of the one item it implements. */
    readonly name: string
    readonly control: ModeControl
    /** The plans it runs, under its name, stopped by a person's stop only. */
    readonly mode: ModeRun
    readonly planPoll: DashboardPlanPoll
    /** The plans it attempted; each is attempted once per watch. */
    readonly attempted: Set<string>
    /** Reads that failed before admission; deferred only until the next poll wait ends. */
    readonly deferredStarts: Map<string, string>
    /** A refused start's bounded cause. Only the attempt itself survives a reload. */
    readonly unstarted: Map<string, string | undefined>
    /**
     * Per plan in review, its delivery record as it was when the watch started a run from a look at
     * its request; while the record is unchanged, that run ended without answering the request.
     */
    readonly rounds: Map<string, string>
    /** Checkpoint the attempts and their feedback digests under the live watch's lock. */
    readonly saveHistory: () => Promise<void>
    /** A rate-limited intake leaves the rest of each watch pass free to run. */
    intakeRetry?: { config: FactoryConfig; reason: string; at: number }
    /** A failed look delays only that delivery, while its record and phase stay the same. */
    readonly requestRetries: Map<
      string,
      {
        state: string
        feedbackStopped?: true
        failures: number
        at: number
        reason: string
        /** The service named the time of the next look. */
        named?: true
      }
    >
    /** The current linked blocker has its own retry, distinct even from an identical local slug. */
    linkedRequest?: string
    /** The last notice successfully delivered per subject. */
    readonly said: Map<string, string>
    readonly leftNotices: LeftPlanNotices
    readonly activity: WatchActivity
    /** The settings the last pass read; the first ones the command or the load read until then. */
    config: FactoryConfig
  }

/** The subject of the watch's waits: one wait reason is said once while it does not change. */
const WAIT_SUBJECT = "wait"

/** The watches running in this process, by checkout root. */
function watchActivities(): Map<string, WatchActivity> {
  return reloadSafeRegistry("watch.activities", () => new Map<string, WatchActivity>())
}

/**
 * Keep what the watch does on disk for a view in another process. A write that fails is logged and
 * changes nothing of the watch.
 */
function noteActivity(watch: Pick<WatchSession, "root" | "activity" | "log">): void {
  saveWatchActivity(watch.root, watch.activity).catch((error: unknown) =>
    watch.log(`${WATCH_NAME} could not keep what it does: ${errorMessage(error)}`),
  )
}

/**
 * Record what the watch does now. `keyed` is the same step with its tracker item named by key
 * alone, where it names one by title; `lookAt` is when it looks again, while it waits for that;
 * `busy` says it works on the step. A step repeated in the same words keeps the time it began.
 */
function doingNow(
  watch: Pick<WatchSession, "root" | "activity" | "log">,
  now: string,
  options: { keyed?: string; lookAt?: number; busy?: boolean } = {},
): void {
  const { activity } = watch
  if (activity.now !== now || activity.since === undefined) {
    activity.since = Date.now()
  }
  activity.now = now
  activity.busy = options.busy
  activity.nextLookAt = options.lookAt
  if (options.keyed !== undefined) {
    activity.keyedNow = { said: now, keyed: options.keyed }
  }
  noteActivity(watch)
}

/** Record the last thing the watch did, with a model-safe form if it carries untrusted text. */
function didLast(
  watch: Pick<WatchSession, "root" | "activity" | "log">,
  last: string,
  keyed?: string,
): void {
  const { activity } = watch
  activity.last = last
  activity.keyedLast = undefined
  if (keyed !== undefined) {
    activity.keyedLast = { said: last, keyed }
  }
  noteActivity(watch)
}

/** Try to deliver a notice, cancellable once the watch has registered its control. */
async function say(
  watch: Pick<WatchSession, "log" | "notify"> & Partial<Pick<WatchSession, "control">>,
  text: string,
  signal = watch.control?.signal,
): Promise<boolean> {
  try {
    await watch.notify.notice(text, signal)
    return true
  } catch (error) {
    if (!(signal?.aborted && error instanceof SessionInterruptedError)) {
      watch.log(`${WATCH_NAME} could not say "${text}": ${errorMessage(error)}`)
    }
    return false
  }
}

/** Retry an undelivered notice when a later pass offers it again for the same subject. */
async function sayOnce(watch: WatchSession, subject: string, text: string): Promise<void> {
  if (watch.said.get(subject) === text) {
    return
  }
  if (await say(watch, text)) {
    watch.said.set(subject, text)
  }
}

/**
 * Record that the watch did `what`: a wait after it is said again, even for the same reason.
 * `keyed` is the same step with its tracker item named by key alone, where it names one by title.
 */
function didSomething(watch: WatchSession, what: string, keyed = what): void {
  watch.said.delete(WAIT_SUBJECT)
  didLast(watch, what, keyed)
}

export type { KeyedStep, PassStep, WatchActivity, WatchHost, WatchPorts, WatchSession }
export {
  didLast,
  didSomething,
  doingNow,
  intakeFailure,
  keyedStep,
  NEXT_PASS,
  noteActivity,
  say,
  sayOnce,
  troubleFor,
  WAIT_SUBJECT,
  waitFor,
  watchActivities,
}
