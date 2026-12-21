import { readFileSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { runLockPath, slugDir, stopRequestPath } from "./checkpoint.ts"
import {
  clearStopRequest,
  planGuardPath,
  runIsStoppable,
  runWorkIsLive,
  underLockGuard,
} from "./checkpointLock.ts"
import {
  IMPLEMENT_COMMAND_NAME,
  STOP_COMMAND_NAME,
  STOP_PLAN_COMMAND_TEXT,
  WATCH_COMMAND_TEXT,
  WATCH_STOP_ARGUMENT,
} from "./commandText.ts"
import { plainCauseText, refusalOf } from "./errorMessage.ts"
import { MAX_ROLE_SUMMARY_CHARACTERS, printableExcerpt } from "./excerpt.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import { isMissingFileError, lstatIfPresent, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { parseJsonText } from "./jsonSpans.ts"
import type { RunLocks } from "./lockOwner.ts"
import { isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"

/** Every route that can write a run's kill-switch marker. */
const STOP_SOURCES = ["dashboard", "chat", "kill-switch", "automatic-repair", "watch"] as const

/** The route that requested a run stop; it is recorded so the run names its actual cause. */
type StopSource = (typeof STOP_SOURCES)[number]

/** A previous release may have recorded only the stop source. */
interface AutomaticRepairStop {
  readonly outcome?: string
  readonly judged?: number
}

const MAX_STOP_MARKER_BYTES = 32_768

const STOP_SOURCE_SET: ReadonlySet<string> = new Set(STOP_SOURCES)

/** Human description of each stop route, as it appears after {@link STOP_REASON_PREFIX}. */
const STOP_SOURCE_DESCRIPTIONS: Readonly<Record<StopSource, string>> = {
  dashboard: "the dashboard",
  chat: `/${STOP_PLAN_COMMAND_TEXT.name}`,
  "kill-switch": `the /${STOP_COMMAND_NAME} kill switch`,
  "automatic-repair": "the automatic repair's own limit",
  watch: `/${WATCH_COMMAND_TEXT.name} ${WATCH_STOP_ARGUMENT}`,
}

/** Description for a legacy timestamp-only or unreadable stop request; it still stops the run. */
const UNATTRIBUTED_STOP_SOURCE = "an unidentified source"

/** Prefix shared by every marker-driven stop reason, so the factory recognizes them all. */
const STOP_REASON_PREFIX = "stop requested from "

/**
 * Write the kill-switch marker for a live run, a failed run under automatic
 * repair, or a plan a person's repair holds, so its stop monitor interrupts every session at once; the marker
 * records which route requested the stop.
 * It is replaced atomically through a sibling temporary file, so a concurrent
 * poll sees either no marker or a complete one and never credits a stop to an
 * unattributed, half-written marker.
 * A lock whose liveness cannot be decided (corrupt or ownerless) fails toward
 * stopping: the marker is still written, which is safe because a fresh run
 * clears any leftover marker when it acquires the lock. A watch passing `runLocks` must first
 * prove that this is still its invocation, and preserves any existing stop under the same guard.
 * @throws {Error} When no live run or repair owns the plan, including a crashed run's stale lock.
 */
async function requestStop(
  root: string,
  slug: string,
  source: StopSource | (AutomaticRepairStop & { source: "automatic-repair" }),
  runLocks?: RunLocks,
): Promise<void> {
  const directory = slugDir(root, slug)
  const writeStop = async (): Promise<void> => {
    if (runLocks) {
      if (!(await runLocks.ownsLock(directory))) {
        throw new Error("the watch no longer owns the run")
      }
      if (await stopRequested(root, slug)) {
        return
      }
    }
    if (!(await runIsStoppable(root, slug))) {
      const stale = await stat(runLockPath(root, slug)).then(
        () => ` (stale lock at ${runLockPath(root, slug)})`,
        () => "",
      )
      throw new Error(`no active Makina run for ${slug}${stale}`)
    }
    let fields: AutomaticRepairStop & { source: StopSource }
    if (typeof source === "string") {
      fields = { source }
    } else {
      fields = source
    }
    await writeFileAtomic(
      stopRequestPath(root, slug),
      `${JSON.stringify({ ...fields, requestedAt: Date.now() })}\n`,
      { mode: PRIVATE_FILE_MODE },
    )
  }
  if (runLocks || (await lstatIfPresent(directory))?.isDirectory()) {
    await underLockGuard(planGuardPath(root, slug), `stop request for '${slug}'`, writeStop)
    return
  }
  await writeStop()
}

/**
 * Lift the stop an exhausted automatic repair left on a plan, once a repair of it
 * has been accepted, so a later load can adopt the run again. Only that route's
 * marker is lifted: a person's stop (dashboard, chat, kill switch) stays, and so
 * does any marker while a run, automatic repair or admission is live, because a
 * marker written then targets that work.
 * @returns Whether a marker was removed.
 */
async function liftAutomaticRepairStop(root: string, slug: string): Promise<boolean> {
  // The repair a person started calls this when its own repair is accepted, so its lock is no bar.
  if (await runWorkIsLive(root, slug)) {
    return false
  }
  let text: string
  try {
    text = await readFile(stopRequestPath(root, slug), "utf8")
  } catch (error) {
    if (isMissingFileError(error)) {
      return false
    }
    throw error
  }
  if (markerSource(text) !== "automatic-repair") {
    return false
  }
  await clearStopRequest(root, slug)
  return true
}

/** The kill-switch marker's text, or undefined when there is none; any other read failure throws. */
function readStopMarker(root: string, slug: string): Promise<string | undefined> {
  return readBoundedStateFile(stopRequestPath(root, slug), MAX_STOP_MARKER_BYTES)
}

/**
 * Whether the marker holds a stop requested after a repair began holding the plan: it exists and
 * is not the text (`baseline`, undefined for none) it had then. A marker that cannot be read still
 * counts, as everywhere else.
 */
async function stopRequestedSince(
  root: string,
  slug: string,
  baseline: string | undefined,
): Promise<boolean> {
  try {
    const text = await readStopMarker(root, slug)
    return text !== undefined && text !== baseline
  } catch {
    return true
  }
}

/**
 * Consume the stop requested at a repair a person started: when the marker is not the text it had
 * when the repair began holding the plan (`baseline`, undefined for none), put it back as it was,
 * so a stop of the repair leaves neither a stop for the next run nor a lost stop of an earlier one.
 * A marker that is gone (the repair's own acceptance lifts an automatic repair's) stays gone. A
 * marker is left alone while other work is live or a lock cannot be judged, since a marker then
 * targets that work. Call it after the repair's lock is released.
 * @throws {Error} When the marker cannot be read, replaced or removed.
 */
async function restoreStopMarker(
  root: string,
  slug: string,
  baseline: string | undefined,
): Promise<void> {
  await underLockGuard(planGuardPath(root, slug), `stop marker of '${slug}'`, async () => {
    if (await runIsStoppable(root, slug)) {
      return
    }
    // A marker gone was lifted or cleared on purpose meanwhile, and one unchanged was never ours.
    const current = await readStopMarker(root, slug)
    if (current === undefined || current === baseline) {
      return
    }
    if (baseline === undefined) {
      await clearStopRequest(root, slug)
      return
    }
    await writeFileAtomic(stopRequestPath(root, slug), baseline, { mode: PRIVATE_FILE_MODE })
  })
}

/**
 * Check for the kill-switch marker with one cheap stat: a missing marker is no
 * stop, while any other failure fails toward stopping, matching
 * {@link stopRequestReason}, so boundary checks and the stop monitor agree.
 */
function stopRequested(root: string, slug: string): Promise<boolean> {
  return stat(stopRequestPath(root, slug)).then(
    () => true,
    (error: unknown) => !isMissingFileError(error),
  )
}

/**
 * The stop reason a present kill-switch marker names, or undefined when no
 * marker exists. A legacy or unreadable marker still counts as a stop and is
 * reported as unattributed rather than credited to a route that did not send it.
 */
async function stopRequestReason(root: string, slug: string): Promise<string | undefined> {
  let text: string
  try {
    text = await readFile(stopRequestPath(root, slug), "utf8")
  } catch (error) {
    return unreadableMarkerReason(error)
  }
  return stopReasonFor(markerSource(text))
}

/**
 * Synchronous {@link stopRequestReason} for a cause that must be named without
 * awaiting; it reads one small marker file only when a run is already stopping.
 */
function stopRequestReasonSync(root: string, slug: string): string | undefined {
  let text: string
  try {
    text = readFileSync(stopRequestPath(root, slug), "utf8")
  } catch (error) {
    return unreadableMarkerReason(error)
  }
  return stopReasonFor(markerSource(text))
}

/** Whether an abort reason was produced from a kill-switch marker. */
function isStopRequestReason(reason: string): boolean {
  return reason.startsWith(STOP_REASON_PREFIX)
}

/**
 * Whether an abort reason is a person's stop: a kill-switch marker some route wrote other than the
 * automatic repair, whose own limit is the host's stop and leaves the run for a person to resume.
 */
function isPersonStopReason(reason: string): boolean {
  return isStopRequestReason(reason) && !isAutomaticRepairStopReason(reason)
}

/** Whether an abort reason is the stop the automatic repair writes once its own limit is spent. */
function isAutomaticRepairStopReason(reason: string): boolean {
  return reason === stopReasonFor("automatic-repair")
}

/** A missing marker is no stop; any other read failure is still a stop, just unattributed. */
function unreadableMarkerReason(error: unknown): string | undefined {
  if (isMissingFileError(error)) {
    return undefined
  }
  return stopReasonFor(undefined)
}

function stopReasonFor(source: StopSource | undefined): string {
  let choice: string
  if (source) {
    choice = STOP_SOURCE_DESCRIPTIONS[source]
  } else {
    choice = UNATTRIBUTED_STOP_SOURCE
  }
  return `${STOP_REASON_PREFIX}${choice}`
}

/** The marker alone owns the hold, so accepting a repair lifts it without rewriting a failed run. */
async function automaticRepairStop(
  root: string,
  slug: string,
): Promise<AutomaticRepairStop | undefined> {
  let text: string | undefined
  try {
    text = await readStopMarker(root, slug)
  } catch (error) {
    throw new Error(refusalOf(`cannot read the stop marker of ${slug}: ${plainCauseText(error)}`), {
      cause: error,
    })
  }
  if (text === undefined) {
    return
  }
  const value = parseJsonText(text)
  if (isPlainRecord(value) && value.source === "automatic-repair") {
    return {
      ...(typeof value.outcome === "string" && {
        outcome: printableExcerpt(value.outcome, MAX_ROLE_SUMMARY_CHARACTERS),
      }),
      ...(isNonNegativeSafeInteger(value.judged) && { judged: value.judged }),
    }
  }
}

function automaticRepairAdvice(slug: string): string {
  return `Automatic repair stopped for ${slug}. Run /${IMPLEMENT_COMMAND_NAME} ${slug} to retry it.`
}

/** Recheck under the admission guard before a mode could clear a newer stop. */
async function requireAutomaticStart(root: string, slug: string): Promise<void> {
  if (await automaticRepairStop(root, slug)) {
    throw new Error(refusalOf(automaticRepairAdvice(slug)))
  }
}

function markerSource(text: string): StopSource | undefined {
  const value = parseJsonText(text)
  if (!isPlainRecord(value)) {
    return undefined
  }
  const { source } = value
  if (typeof source === "string" && STOP_SOURCE_SET.has(source)) {
    return source as StopSource
  }
  return undefined
}

export type { AutomaticRepairStop, StopSource }
export {
  automaticRepairAdvice,
  automaticRepairStop,
  isAutomaticRepairStopReason,
  isPersonStopReason,
  isStopRequestReason,
  liftAutomaticRepairStop,
  readStopMarker,
  requestStop,
  requireAutomaticStart,
  restoreStopMarker,
  STOP_SOURCES,
  stopRequested,
  stopRequestedSince,
  stopRequestReason,
  stopRequestReasonSync,
}
