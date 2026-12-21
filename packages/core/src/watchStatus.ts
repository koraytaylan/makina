/**
 * `/makina-watch status`: whether the watch is on, since when and in which conversation, what it
 * last did and what it waits for, the plans in review with their requests, the work the settings
 * select, and the intake records.
 * Every list is capped, and each part that cannot be read says so without hiding the others.
 * A status a model reads names each tracker item by its key alone, never by its title.
 */

import { compareCodeUnits } from "./compare.ts"
import { loadFactoryConfig } from "./config.ts"
import { countOf } from "./countText.ts"
import { loadDashboardPlans } from "./dashboard.ts"
import { type DashboardPlan, RUN_STATE_LABELS } from "./dashboardTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { type IntakeStatusEntry, intakeStatus } from "./intakeStatus.ts"
import {
  closeFailureText,
  completionWarning,
  intakeRetryTime,
  TRACKER_STATE_UNCHANGED,
} from "./intakeText.ts"
import {
  isLegacyScopedWatch,
  readWatchRecord,
  registeredWatchOf,
  unverifiedWatchText,
  type WatchRecord,
} from "./modeControl.ts"
import { plansLeftOut } from "./modeRuns.ts"
import { plansLeftOutText, sourceSelection } from "./sourceSelection.ts"
import type { FactoryConfig } from "./types.ts"
import { readWatchActivity } from "./watchActivityRecord.ts"
import { runName, WATCH_NAME } from "./watchNames.ts"
import { keyedStep, type WatchActivity, watchActivities } from "./watchSession.ts"

/** Who reads a status: a person, who is shown each tracker item's title, or a model, which is not. */
type StatusReader = "person" | "model"

/** Entries each list of the status shows; the rest are counted. */
const MAX_STATUS_ENTRIES = 5

/** At most {@link MAX_STATUS_ENTRIES} of `entries`, joined, with how many more there are. */
function cappedList(entries: readonly string[]): string {
  const shown = entries.slice(0, MAX_STATUS_ENTRIES).join("; ")
  const more = entries.length - MAX_STATUS_ENTRIES
  if (more > 0) {
    return `${shown}; and ${more} more`
  }
  return shown
}

/** Which conversation `sessionId` is, as the asking conversation reads it. */
function conversationOf(record: Pick<WatchRecord, "sessionId">, asking: string): string {
  if (record.sessionId === asking) {
    return "this conversation"
  }
  return "another conversation"
}

/** When the watch was started, as a person reads it. */
function since(startedAt: number): string {
  return new Date(startedAt).toISOString()
}

function nextLookLine(at: number | undefined): string {
  const next = new Date(at ?? Number.NaN)
  if (Number.isNaN(next.getTime())) {
    return ""
  }
  return ` Next look: ${next.toISOString()}.`
}

/** What a watch in this process last did and does now, as `reader` may read it. */
function activitySteps(
  activity: WatchActivity,
  reader: StatusReader,
): { last: string; now: string } {
  if (reader === "person") {
    return { last: activity.last ?? "nothing yet", now: activity.now }
  }
  return {
    last: keyedStep(activity.last, activity.keyedLast) ?? "nothing yet",
    now: keyedStep(activity.now, activity.keyedNow) ?? activity.now,
  }
}

/**
 * The state line: on in this process, on in another, off and resuming at the next load, or off. A
 * registration whose lock cannot be verified is none of these: it is said with its cause.
 */
async function stateLine(root: string, asking: string, reader: StatusReader): Promise<string> {
  const activity = watchActivities().get(root)
  if (activity !== undefined) {
    const { last, now } = activitySteps(activity, reader)
    return `${runName(activity.item)}: on since ${since(activity.startedAt)} in ${conversationOf(activity, asking)}. Last: ${last}. Now: ${now}.${nextLookLine(activity.nextLookAt)}`
  }
  const registered = await registeredWatchOf(root)
  const unverified = unverifiedWatchText(registered?.lockError)
  if (unverified !== undefined) {
    return `${WATCH_NAME}: ${unverified}.`
  }
  const live = registered !== undefined
  let record: WatchRecord | undefined
  try {
    record = await readWatchRecord(root)
  } catch (error) {
    return `${WATCH_NAME}: ${onOrOff(live)}; its record cannot be read: ${errorMessage(error)}.`
  }
  if (live) {
    let where = ""
    if (record !== undefined) {
      where = ` since ${since(record.startedAt)} in ${conversationOf(record, asking)}`
    }
    if (reader === "person") {
      const persisted = await readWatchActivity(root, record?.startedAt).catch(() => undefined)
      if (persisted !== undefined) {
        return `${runName(record?.item)}: on${where}, running in another process. Last: ${persisted.last ?? "nothing yet"}. Now: ${persisted.now}.${nextLookLine(persisted.nextLookAt)}`
      }
    }
    return `${runName(record?.item)}: on${where}, running in another process, which alone knows what it is doing now.`
  }
  if (record !== undefined) {
    if (isLegacyScopedWatch(record)) {
      return `${runName(record.item)}: off; its saved record has no verified tracker.`
    }
    return `${runName(record.item)}: off; it resumes at the next plugin load in ${conversationOf(record, asking)} (on since ${since(record.startedAt)}).`
  }
  return `${WATCH_NAME}: off.`
}

function onOrOff(live: boolean): string {
  if (live) {
    return "on"
  }
  return "off"
}

/** The plans in review with their request URLs, oldest plan first. */
async function reviewLine(getPlans: () => Promise<readonly DashboardPlan[]>): Promise<string> {
  try {
    const reviews = (await getPlans())
      .filter((plan) => plan.execution === RUN_STATE_LABELS.review)
      .sort((left, right) => compareCodeUnits(left.slug, right.slug))
      .map((plan) => `${plan.slug} at ${plan.checkpoint?.delivery?.url ?? "its request"}`)
    if (reviews.length === 0) {
      return "Plans in review: none."
    }
    return `Plans in review (${reviews.length}): ${cappedList(reviews)}.`
  } catch (error) {
    return `Plans in review: cannot be read: ${errorMessage(error)}.`
  }
}

/** Where a taken item stands, in words: an item whose record says `planning` is being read. */
function stateWords(state: IntakeStatusEntry["state"]): string {
  if (state === "planning") {
    return "being read"
  }
  if (state === "completed") {
    return `complete. ${TRACKER_STATE_UNCHANGED}`
  }
  return state
}

/** One taken item of the intake line, as `reader` may read it. */
function intakeEntry(entry: IntakeStatusEntry, reader: StatusReader): string {
  let state = stateWords(entry.state)
  if (entry.partsRetry !== undefined) {
    state = `deferred, ${intakeRetryTime(entry.partsRetry)}`
  }
  if (entry.approvalRetry !== undefined) {
    state = `approval refused, ${intakeRetryTime(entry.approvalRetry)}`
    if (reader === "person") {
      state += `. ${entry.approvalRetry.cause}`
    }
  }
  if (entry.closeRetry !== undefined) {
    state = `${closeFailureText(entry.closeRetry, reader)}, ${intakeRetryTime(entry.closeRetry)}`
  }
  state += completionWarning(entry.completionDelivery)
  if (reader === "person") {
    return `${entry.key} "${entry.title}": ${state}`
  }
  return `${entry.key}: ${state}`
}

/** The intake records of the configured tracker, or nothing when the source is the plan records. */
async function intakeLine(
  root: string,
  config: FactoryConfig,
  reader: StatusReader,
): Promise<string | undefined> {
  if (config.source === undefined) {
    return undefined
  }
  try {
    const entries = (await intakeStatus(root, config))
      .sort(
        (a, b) =>
          Number(Boolean(b.closeRetry ?? b.partsRetry ?? b.approvalRetry)) -
          Number(Boolean(a.closeRetry ?? a.partsRetry ?? a.approvalRetry)),
      )
      .map((entry) => intakeEntry(entry, reader))
    if (entries.length === 0) {
      return `Intake from ${config.source.kind}: no item taken yet.`
    }
    return `Intake from ${config.source.kind} (${countOf(entries.length, "item")}): ${cappedList(entries)}.`
  } catch (error) {
    return `Intake from ${config.source.kind}: cannot be read: ${errorMessage(error)}.`
  }
}

/**
 * The work the settings select, with the unfinished plans the plan filter leaves out, or the line
 * saying the plans cannot be read to count them.
 */
async function selectionLine(
  root: string,
  config: FactoryConfig,
  getPlans: () => Promise<readonly DashboardPlan[]>,
): Promise<string> {
  const work = `Work: ${sourceSelection(config)}`
  try {
    let leftOutCount = 0
    if (config.planFilter !== undefined) {
      leftOutCount = await plansLeftOut(root, config.planFilter, await getPlans())
    }
    const leftOut = plansLeftOutText(config.planFilter, leftOutCount)
    if (leftOut === undefined) {
      return `${work}.`
    }
    return `${work}; ${leftOut}.`
  } catch (error) {
    return `${work}; the plans its filter leaves out cannot be counted: ${errorMessage(error)}.`
  }
}

/** The lines of the settings read now: the work they select and the intake, or why they cannot be read. */
async function settingsLines(
  root: string,
  reader: StatusReader,
  getPlans: () => Promise<readonly DashboardPlan[]>,
): Promise<string[]> {
  let config: FactoryConfig
  try {
    config = await loadFactoryConfig(root, { apply: false })
  } catch (error) {
    return [`Settings: cannot be read: ${errorMessage(error)}.`]
  }
  const lines = [await selectionLine(root, config, getPlans)]
  const intake = await intakeLine(root, config, reader)
  if (intake !== undefined) {
    lines.push(intake)
  }
  return lines
}

/**
 * The status of the watch of `root`'s repository, as the conversation `asking` reads it. For the
 * reader `model`, what a tool returns, every tracker item is named by its key alone.
 */
async function watchStatusText(
  root: string,
  asking: string,
  reader: StatusReader = "person",
): Promise<string> {
  let plans: Promise<DashboardPlan[]> | undefined
  const getPlans = (): Promise<DashboardPlan[]> => {
    plans ??= loadDashboardPlans(root, "schedule")
    return plans
  }
  const lines = [await stateLine(root, asking, reader), await reviewLine(getPlans)]
  lines.push(...(await settingsLines(root, reader, getPlans)))
  return lines.join("\n")
}

export type { StatusReader }
export { watchStatusText }
