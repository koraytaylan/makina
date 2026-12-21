/**
 * What the watch is doing, kept beside its record (`on.json`) for a view that may run in another
 * process: the step it does now, the last thing it did and when it looks next, in the words a person
 * reads (`KeyedStep.said`). Nothing here is given to a model: a step that names a tracker item names
 * it by its title. The record is an observation, so a write that fails never changes the watch.
 */
import { mkdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { printableStart, printableText } from "./excerpt.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { journalFailure } from "./journal.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { watchRecordPath } from "./modeControl.ts"
import { isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"
import { createKeyedSerializer, type KeyedSerializer } from "./sequential.ts"
import { repositoryIdentity } from "./stateHome.ts"

/** The file beside the watch record that holds what the watch does. */
const WATCH_ACTIVITY_NAME = "activity.json"
/** Cap on the activity record's size; a larger file is not one makina wrote. */
const MAX_WATCH_ACTIVITY_BYTES = 8192
/** Longest step the record keeps. */
const MAX_WATCH_STEP_CHARACTERS = 400

/** What the watch does, as it is kept: `startedAt` ties it to the watch record it belongs to. */
interface WatchActivityRecord {
  startedAt: number
  now: string
  last?: string
  /** When the watch looks again, while it waits for that. */
  nextLookAt?: number
  /** When the step in `now` began. */
  since?: number
  /** The watch works on the step, rather than waiting for its next look. */
  busy?: true
  /** What the last pass could not do; absent once a pass does without a failure. */
  trouble?: string
  /** When the watch tries again, where a service or the watch named a time. */
  retryAt?: number
  updatedAt: number
}

/** What the writer of the activity record is given: the fields of `WatchActivity` the record keeps. */
interface WatchActivityState {
  readonly startedAt: number
  readonly now: string
  readonly last?: string
  readonly nextLookAt?: number
  readonly since?: number
  readonly busy?: boolean
  readonly trouble?: string
  readonly retryAt?: number
}

const KEYS: ReadonlySet<string> = new Set([
  "startedAt",
  "now",
  "last",
  "nextLookAt",
  "since",
  "busy",
  "trouble",
  "retryAt",
  "updatedAt",
])

/** The keys that hold a time, each a whole number of at least 0 when present. */
const OPTIONAL_TIMES = ["nextLookAt", "since", "retryAt"] as const

function isStep(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value !== "" &&
    value.length <= MAX_WATCH_STEP_CHARACTERS &&
    printableText(value) === value
  )
}

/** Why `value` is not a watch activity record, or undefined when it is one. */
function watchActivityIssue(value: unknown): string | undefined {
  if (!isPlainRecord(value)) {
    return "it is not an object"
  }
  const unknown = Object.keys(value).find((key) => !KEYS.has(key))
  if (unknown !== undefined) {
    return `it has the unknown key ${JSON.stringify(unknown)}`
  }
  if (!(isNonNegativeSafeInteger(value.startedAt) && isNonNegativeSafeInteger(value.updatedAt))) {
    return "startedAt and updatedAt must be whole numbers of at least 0"
  }
  if (!isStep(value.now)) {
    return "now must be one printable line"
  }
  return detailIssue(value)
}

/** The issue of the keys a record may leave out. */
function detailIssue(value: Record<string, unknown>): string | undefined {
  if (value.last !== undefined && !isStep(value.last)) {
    return "last must be one printable line"
  }
  if (value.trouble !== undefined && !isStep(value.trouble)) {
    return "trouble must be one printable line"
  }
  if (value.busy !== undefined && value.busy !== true) {
    return "busy must be true"
  }
  const time = OPTIONAL_TIMES.find(
    (key) => value[key] !== undefined && !isNonNegativeSafeInteger(value[key]),
  )
  if (time !== undefined) {
    return `${time} must be a whole number of at least 0`
  }
  return undefined
}

async function activityPath(root: string, repository?: string): Promise<string> {
  const resolved = repository ?? (await repositoryIdentity(root))
  return join(dirname(watchRecordPath(resolved)), WATCH_ACTIVITY_NAME)
}

/** Told the checkout root after every activity record written or removed in this process. */
type WatchActivityListener = (root: string) => void

function activityListeners(): Set<WatchActivityListener> {
  return reloadSafeRegistry("watch.activityListeners", () => new Set<WatchActivityListener>())
}

/**
 * Ask to be told, with the checkout root, after every activity record written or removed in this
 * process, as {@link onWorkChange} (`workCards.ts`) tells of a work card. A listener that throws is
 * journaled and swallowed. Answers the function that stops the telling.
 */
function onWatchActivityChange(listener: WatchActivityListener): () => void {
  activityListeners().add(listener)
  return () => {
    activityListeners().delete(listener)
  }
}

function tellActivityChange(root: string): void {
  for (const listener of [...activityListeners()]) {
    try {
      listener(root)
    } catch (error) {
      journalFailure("watch activity listener", error)
    }
  }
}

function activityWrites(): KeyedSerializer {
  return reloadSafeRegistry("watch.activityWrites", () => createKeyedSerializer())
}

/** The record of `activity` as it is kept: its steps made one bounded line each. */
function activityRecord(activity: WatchActivityState, at: number): WatchActivityRecord {
  const record: WatchActivityRecord = {
    startedAt: activity.startedAt,
    now: printableStart(activity.now, MAX_WATCH_STEP_CHARACTERS) || "working",
    updatedAt: at,
  }
  const last = printableStart(activity.last ?? "", MAX_WATCH_STEP_CHARACTERS)
  if (last !== "") {
    record.last = last
  }
  for (const key of OPTIONAL_TIMES) {
    const time = activity[key]
    if (time !== undefined) {
      record[key] = time
    }
  }
  if (activity.busy === true) {
    record.busy = true
  }
  const trouble = printableStart(activity.trouble ?? "", MAX_WATCH_STEP_CHARACTERS)
  if (trouble !== "") {
    record.trouble = trouble
  }
  return record
}

/**
 * Keep what the watch of `root`'s repository does as of now, after the writes of the same watch
 * before it, then tell the listeners.
 * @throws {Error} The write's own failure, for the caller to log.
 */
async function saveWatchActivity(root: string, activity: WatchActivityState): Promise<void> {
  const text = `${JSON.stringify(activityRecord(activity, Date.now()))}\n`
  await activityWrites().run(root, async () => {
    const path = await activityPath(root)
    await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    await writeFileAtomic(path, text, { mode: PRIVATE_FILE_MODE })
  })
  tellActivityChange(root)
}

/**
 * Remove the activity record of `root`'s repository, after the writes before it, then tell the
 * listeners; one already gone is no failure.
 * @throws {Error} The removal's own failure, for the caller to log.
 */
async function removeWatchActivity(root: string): Promise<void> {
  await activityWrites().run(root, async () => {
    await rm(await activityPath(root), { force: true })
  })
  tellActivityChange(root)
}

/**
 * What the watch of `root`'s repository does, when its record is sound and belongs to the watch
 * started at `startedAt`; undefined when there is none, it is of another watch, or it is unsound.
 * @throws {Error} When the file cannot be read for another reason than being absent.
 */
async function readWatchActivity(
  root: string,
  startedAt: number | undefined,
  repository?: string,
): Promise<WatchActivityRecord | undefined> {
  const text = await readBoundedStateFile(
    await activityPath(root, repository),
    MAX_WATCH_ACTIVITY_BYTES,
  )
  if (text === undefined) {
    return undefined
  }
  const value = parseJsonText(text)
  if (watchActivityIssue(value) !== undefined) {
    return undefined
  }
  const record = value as WatchActivityRecord
  if (startedAt !== undefined && record.startedAt !== startedAt) {
    return undefined
  }
  return record
}

export type { WatchActivityRecord, WatchActivityState }
export {
  MAX_WATCH_ACTIVITY_BYTES,
  MAX_WATCH_STEP_CHARACTERS,
  onWatchActivityChange,
  readWatchActivity,
  removeWatchActivity,
  saveWatchActivity,
  watchActivityIssue,
}
