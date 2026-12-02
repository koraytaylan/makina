/**
 * `/makina-watch status`: whether the watch is on, since when and in which conversation, what it
 * last did and what it waits for, the plans in review with their requests, and the intake records.
 * Every list is capped, and each part that cannot be read says so without hiding the others.
 */
import { compareCodeUnits } from "./compare.ts"
import { loadFactoryConfig } from "./config.ts"
import { countOf } from "./countText.ts"
import { loadDashboardPlans } from "./dashboard.ts"
import { RUN_STATE_LABELS } from "./dashboardTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { intakeStatus } from "./intakeStatus.ts"
import { readWatchRecord, type WatchRecord, watchIsLive } from "./modeControl.ts"
import type { FactoryConfig } from "./types.ts"
import { WATCH_NAME, watchActivities } from "./watchSession.ts"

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

/** The state line: on in this process, on in another, off and resuming at the next load, or off. */
async function stateLine(root: string, asking: string): Promise<string> {
  const activity = watchActivities().get(root)
  if (activity !== undefined) {
    const last = activity.last ?? "nothing yet"
    return `${WATCH_NAME}: on since ${since(activity.startedAt)} in ${conversationOf(activity, asking)}. Last: ${last}. Now: ${activity.now}.`
  }
  const live = await watchIsLive(root)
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
    return `${WATCH_NAME}: on${where}, running in another process, which alone knows what it is doing now.`
  }
  if (record !== undefined) {
    return `${WATCH_NAME}: off; it resumes at the next plugin load in ${conversationOf(record, asking)} (on since ${since(record.startedAt)}).`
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
async function reviewLine(root: string): Promise<string> {
  try {
    const reviews = (await loadDashboardPlans(root))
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

/** The intake records of the configured tracker, or nothing when the source is the plan records. */
async function intakeLine(root: string, config: FactoryConfig): Promise<string | undefined> {
  if (config.source === undefined) {
    return undefined
  }
  try {
    const entries = (await intakeStatus(root, config)).map(
      (entry) => `${entry.key} "${entry.title}": ${entry.state}`,
    )
    if (entries.length === 0) {
      return `Intake from ${config.source.kind}: no item taken yet.`
    }
    return `Intake from ${config.source.kind} (${countOf(entries.length, "item")}): ${cappedList(entries)}.`
  } catch (error) {
    return `Intake from ${config.source.kind}: cannot be read: ${errorMessage(error)}.`
  }
}

/** The intake line of the settings read now, or the line saying they cannot be read. */
async function settingsLine(root: string): Promise<string | undefined> {
  let config: FactoryConfig
  try {
    config = await loadFactoryConfig(root)
  } catch (error) {
    return `Settings: cannot be read: ${errorMessage(error)}.`
  }
  return intakeLine(root, config)
}

/** The status of the watch of `root`'s repository, as the conversation `asking` reads it. */
async function watchStatusText(root: string, asking: string): Promise<string> {
  const lines = [await stateLine(root, asking), await reviewLine(root)]
  const settings = await settingsLine(root)
  if (settings !== undefined) {
    lines.push(settings)
  }
  return lines.join("\n")
}

export { watchStatusText }
