/**
 * Stop control for the two modes that keep starting runs, auto mode and the watch, and the record
 * that says the watch is on. Both register with {@link startControl}, so a kill switch in any
 * process ends the mode itself and not only the run it is on: a stopped mode starts nothing further.
 * Both the watch and auto mode are exclusive in their repository.
 */
import { mkdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  type ControlKind,
  type ControlOptions,
  type ControlTarget,
  controlDir,
  controlStopPath,
  liveControls,
  pruneControlDirectory,
  requestControlStop,
  startControl,
} from "./backgroundControl.ts"
import { LockHeldError, underLockGuard } from "./checkpointLock.ts"
import { WATCH_COMMAND_TEXT, WATCH_STATUS_ARGUMENT } from "./commandText.ts"
import { unverifiedModeText } from "./controlLockState.ts"
import { asRefusal, errorCode } from "./errorMessage.ts"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  pathPresent,
  writeFileAtomic,
} from "./fsPath.ts"
import { parseJsonText } from "./jsonSpans.ts"
import {
  clearAttempts,
  MAX_MODE_RECORD_BYTES,
  type ModeControl,
  observeAttempts,
  readAttempts,
} from "./modeAttempts.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { hasExactKeys, isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"
import { DIGEST_PATTERN } from "./sha256.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "./stateHome.ts"

/** Abort reason recorded when a kill switch stops auto mode. */
const AUTO_MODE_STOP_REASON = "auto mode stopped by the Makina kill switch"
/** Abort reason recorded when `/makina-watch stop` or a kill switch stops the watch. */
const WATCH_STOP_REASON = "the watch was stopped"

const AUTO_MODE: ControlKind = {
  directory: "auto",
  stopReason: AUTO_MODE_STOP_REASON,
  finished: "auto mode already ended",
  clearObservation: clearAttempts,
}

const WATCH: ControlKind = {
  directory: "watch",
  stopReason: WATCH_STOP_REASON,
  finished: "the watch already ended",
  clearObservation: clearAttempts,
  resumeRecord: (repository, token) => {
    if (token === WATCH_TOKEN) {
      return watchRecordPath(repository)
    }
  },
}

/** The watch's one lock name: a second watch of the repository finds it taken. */
const WATCH_TOKEN = "watch"
/** Auto mode's one lock name: a second auto mode of the repository finds it taken. */
const AUTO_MODE_TOKEN = "auto"
/** The name auto mode puts itself on the Now view under; its mode's own marker stops it. */
const AUTO_MODE_OPERATION = "Auto mode"
/** The file beside the watch's lock that says the watch is on, kept across a plugin reload. */
const WATCH_RECORD_NAME = "on.json"
/** The error code of an exclusive write that found its file. */
const FILE_EXISTS_CODE = "EEXIST"

/** What each mode is called in a stop confirmation and its outcome. */
const MODE_LABELS = { auto: "auto mode", watch: "the watch" } as const

/** A live mode a kill switch can stop; `lockError` marks a lock that could not be judged. */
interface ModeTarget {
  kind: keyof typeof MODE_LABELS
  token: string
  lockError?: string
}

/** That the watch is on: the checkout it runs in and the conversation it reports to. */
interface WatchRecordBase {
  root: string
  sessionId: string
  /** When it was started, in milliseconds since the epoch. */
  startedAt: number
  /** Each attempted plan, with the delivery digest of its last feedback attempt if any. */
  history?: Readonly<Record<string, string | null>>
}

/** The key and tracker identity of a run scoped to one item, kept together across a reload. */
type WatchScope =
  | { readonly item?: undefined; readonly tracker?: undefined }
  | { readonly item: string; readonly tracker: string }

type WatchStart = WatchRecordBase & WatchScope

/** Older records can name an item without a verified tracker. They cannot start a watch. */
type LegacyScopedWatch = WatchRecordBase & { item: string; tracker?: undefined }
type WatchRecord = WatchStart | LegacyScopedWatch

function isLegacyScopedWatch(record: WatchRecord): record is LegacyScopedWatch {
  return record.item !== undefined && record.tracker === undefined
}

const WATCH_RECORD_KEYS: readonly (keyof WatchRecord)[] = ["root", "sessionId", "startedAt"]
const LEGACY_SCOPED_WATCH_RECORD_KEYS = [...WATCH_RECORD_KEYS, "item"]
const SCOPED_WATCH_RECORD_KEYS = [...LEGACY_SCOPED_WATCH_RECORD_KEYS, "tracker"]

type ModeOptions = Pick<ControlOptions, "pollIntervalMs" | "onCleanupFailure">

interface ExclusiveModeSpec {
  readonly kind: ControlKind
  readonly modeKey: keyof typeof MODE_LABELS
  readonly token: string
  readonly busyText: string
}

const AUTO_MODE_SPEC: ExclusiveModeSpec = {
  kind: AUTO_MODE,
  modeKey: "auto",
  token: AUTO_MODE_TOKEN,
  busyText: "auto mode is already running for this repository",
}

const WATCH_SPEC: ExclusiveModeSpec = {
  kind: WATCH,
  modeKey: "watch",
  token: WATCH_TOKEN,
  busyText: "a watch is already running for this repository",
}

/** Guard directory serializing opposing mode checks and lock acquisition for `repository`. */
function modeGuardPath(repository: string): string {
  return join(makinaStateHome(), "modes", `${repoKey(repository)}.guard`)
}

/** Refusal text when the opposing exclusive mode already holds or may hold its lock. */
async function opposingModeRefusal(
  starting: keyof typeof MODE_LABELS,
  checkout: string,
  repository: string,
): Promise<string | undefined> {
  if (starting === "auto") {
    const watch = await registeredWatchOf(checkout, repository)
    if (watch !== undefined) {
      return unverifiedWatchText(watch.lockError) ?? WATCH_IMPLEMENTS
    }
    return undefined
  }
  const [auto] = await liveControls(AUTO_MODE, checkout, repository)
  if (auto !== undefined) {
    return (
      unverifiedModeText("auto", auto.lockError) ??
      "auto mode is already running for this repository"
    )
  }
  return undefined
}

/** Register under the repository's mode guard, ruling out the opposing mode and reaping a dead owner. */
async function registerExclusiveControl(
  spec: ExclusiveModeSpec,
  checkout: string,
  parent: AbortSignal,
  options: ModeOptions & { readonly reaping?: false; readonly repository: string },
): Promise<ModeControl> {
  const { kind, modeKey, token, busyText } = spec
  const { repository } = options
  const conflicting = await opposingModeRefusal(modeKey, checkout, repository)
  if (conflicting !== undefined) {
    throw new Error(asRefusal(conflicting))
  }
  const label = MODE_LABELS[modeKey]
  const refusalText = (lockError: string | undefined) =>
    unverifiedModeText(modeKey, lockError) ?? busyText
  try {
    const control = await startControl(kind, checkout, parent, {
      ...options,
      label,
      token,
      repository,
    })
    return observeAttempts(control, kind, repository, token)
  } catch (error) {
    if (error instanceof LockHeldError) {
      throw new Error(asRefusal(refusalText(error.message)), { cause: error })
    }
    if (errorCode(error) !== FILE_EXISTS_CODE) {
      throw error
    }
    if (options.reaping === false) {
      throw new Error(asRefusal(refusalText(undefined)), { cause: error })
    }
    const [listed] = await liveControls(kind, checkout, repository)
    if (listed !== undefined) {
      throw new Error(asRefusal(refusalText(listed.lockError)), { cause: error })
    }
    return registerExclusiveControl(spec, checkout, parent, { ...options, reaping: false })
  }
}

/** Hold the repository's guard across a mode's registration or the removal of a dormant watch. */
async function underModeGuard<T>(
  spec: ExclusiveModeSpec,
  repository: string,
  step: () => Promise<T>,
): Promise<T> {
  const { modeKey, busyText } = spec
  const guard = modeGuardPath(repository)
  await mkdir(dirname(guard), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  try {
    return await underLockGuard(guard, `${MODE_LABELS[modeKey]} mode startup is active`, step)
  } catch (error) {
    if (error instanceof LockHeldError) {
      const refusal = unverifiedModeText(modeKey, error.message) ?? busyText
      throw new Error(asRefusal(refusal), { cause: error })
    }
    throw error
  }
}

/** Register the one auto mode of `checkout`'s repository, so a second auto mode is refused and a kill switch ends it. */
async function startAutoModeControl(
  checkout: string,
  parent: AbortSignal,
  options: ModeOptions = {},
): Promise<ModeControl> {
  const repository = await repositoryIdentity(checkout)
  return underModeGuard(AUTO_MODE_SPEC, repository, () =>
    registerExclusiveControl(AUTO_MODE_SPEC, checkout, parent, { ...options, repository }),
  )
}

/** What every surface says of a registered watch whose lock could not be judged ({@link unverifiedModeText}). */
function unverifiedWatchText(lockError: string | undefined): string | undefined {
  return unverifiedModeText("watch", lockError)
}

/**
 * Why no watch is started or resumed over the registered watch `listed`: it runs, or its lock cannot
 * be judged, and then the cause is named.
 */
function registeredWatch(listed: Pick<ControlTarget, "lockError">): string {
  return unverifiedWatchText(listed.lockError) ?? "a watch is already running for this repository"
}

/**
 * Register the watch of `checkout`'s repository. A lock already there is judged before the watch is
 * refused: the lock of a watch whose process no longer exists is reaped and the registration tried
 * once more, so a crashed watch never keeps the next one out.
 */
function startWatchControl(
  checkout: string,
  parent: AbortSignal,
  options: ModeOptions = {},
): Promise<ModeControl> {
  return underWatchGuard(checkout, (repository) =>
    registerExclusiveControl(WATCH_SPEC, checkout, parent, { ...options, repository }),
  )
}

/** Serialize the watch's registration and the decisions that can remove its saved record. */
async function underWatchGuard<T>(
  checkout: string,
  step: (repository: string) => Promise<T>,
): Promise<T> {
  const repository = await repositoryIdentity(checkout)
  return underModeGuard(WATCH_SPEC, repository, () => step(repository))
}

/** Reserve the watch only while the record read before locating its conversation still agrees. */
function resumeWatchControl(
  start: WatchStart,
  parent: AbortSignal,
  options: ModeOptions,
): Promise<ModeControl | undefined> {
  return underWatchGuard(start.root, async (repository) => {
    const current = await resumableWatchRecord(start.root, repository, true)
    if (!isDeepStrictEqual(current, start)) {
      return
    }
    return registerExclusiveControl(WATCH_SPEC, start.root, parent, { ...options, repository })
  })
}

function liveModeAttempts(
  kind: ModeTarget["kind"],
  repository: string,
): Promise<ReadonlySet<string> | undefined> {
  if (kind === "auto") {
    return readAttempts(AUTO_MODE, repository, AUTO_MODE_TOKEN)
  }
  return readAttempts(WATCH, repository, WATCH_TOKEN)
}

/** The live modes of `checkout`'s repository: its watch first, then every auto mode. */
async function liveModes(checkout: string, repository?: string): Promise<ModeTarget[]> {
  const resolved = repository ?? (await repositoryIdentity(checkout))
  const [watches, autoModes] = await Promise.all([
    liveControls(WATCH, checkout, resolved),
    liveControls(AUTO_MODE, checkout, resolved),
  ])
  return [
    ...watches.map(({ token, lockError }): ModeTarget => ({ kind: "watch", token, lockError })),
    ...autoModes.map(({ token, lockError }): ModeTarget => ({ kind: "auto", token, lockError })),
  ]
}

/** The live auto modes of `checkout`'s repository, without probing the watch lock. */
async function liveAutoModes(checkout: string, repository?: string): Promise<ModeTarget[]> {
  const autoModes = await liveControls(AUTO_MODE, checkout, repository)
  return autoModes.map(({ token, lockError }): ModeTarget => ({ kind: "auto", token, lockError }))
}

/**
 * Write the stop marker of one live mode.
 * @throws {Error} When the mode already ended, or with the real cause when that cannot be told.
 */
function requestModeStop(
  checkout: string,
  target: Pick<ModeTarget, "kind" | "token">,
): Promise<void> {
  if (target.kind === "watch") {
    return underWatchGuard(checkout, () => requestControlStop(WATCH, checkout, target.token))
  }
  return requestControlStop(AUTO_MODE, checkout, target.token)
}

/**
 * The watch registered for `checkout`'s repository, or undefined when none is. `lockError` marks a
 * lock that could not be judged: a watch may be running, which is said with that cause
 * ({@link unverifiedWatchText}) and never as a watch that runs.
 */
async function registeredWatchOf(
  checkout: string,
  repository?: string,
): Promise<Pick<ModeTarget, "lockError"> | undefined> {
  const [listed] = await liveControls(WATCH, checkout, repository)
  return listed
}

/** What a bare implement is told while the watch runs: the watch already does auto mode's work. */
const WATCH_IMPLEMENTS = `the watch is running for this repository and already implements every plan that is ready; /${WATCH_COMMAND_TEXT.name} ${WATCH_STATUS_ARGUMENT} shows what it is doing`

/**
 * Why auto mode is not started over the watch of `checkout`'s repository, which would start the same
 * plans, or undefined when no watch is registered: the watch runs, or it may be running under a lock
 * that cannot be judged, which is said with its cause.
 */
async function autoModeKeptOut(checkout: string, repository?: string): Promise<string | undefined> {
  const resolved = repository ?? (await repositoryIdentity(checkout))
  const watch = await registeredWatchOf(checkout, resolved)
  if (watch !== undefined) {
    return unverifiedWatchText(watch.lockError) ?? WATCH_IMPLEMENTS
  }
  const [auto] = await liveControls(AUTO_MODE, checkout, resolved)
  if (auto !== undefined) {
    return (
      unverifiedModeText("auto", auto.lockError) ??
      "auto mode is already running for this repository"
    )
  }
  return undefined
}

/** Whether a watch of `checkout`'s repository is registered by a live process or an unjudgeable lock. */
async function watchIsLive(checkout: string): Promise<boolean> {
  return (await registeredWatchOf(checkout)) !== undefined
}

/**
 * Write the watch's stop marker. The watch command holds the mode guard across this request
 * and its check for a dormant record.
 * @throws {Error} When no watch is registered, or with the real cause when that cannot be told.
 */
function requestWatchStop(checkout: string): Promise<void> {
  return requestControlStop(WATCH, checkout, WATCH_TOKEN)
}

/** Whether the watch of `checkout`'s repository was asked to stop and has not ended yet. */
async function watchStopRequested(checkout: string, repository?: string): Promise<boolean> {
  const resolved = repository ?? (await repositoryIdentity(checkout))
  return pathPresent(controlStopPath(WATCH, resolved, WATCH_TOKEN))
}

function watchRecordPath(repository: string): string {
  return join(controlDir(WATCH, repository), WATCH_RECORD_NAME)
}

function validWatchHistory(history: unknown): boolean {
  return (
    history === undefined ||
    (isPlainRecord(history) &&
      Object.entries(history).every(
        ([slug, state]) =>
          planDirectoryPattern.test(slug) &&
          (state === null || (typeof state === "string" && DIGEST_PATTERN.test(state))),
      ))
  )
}

/** Why `value` is not a watch record, or undefined when it is one. */
function watchRecordIssue(value: unknown): string | undefined {
  if (value === undefined) {
    return "it is not JSON"
  }
  const keysIssue = `it must hold exactly ${WATCH_RECORD_KEYS.join(", ")}, and may also hold history, item and its tracker`
  if (!isPlainRecord(value)) {
    return keysIssue
  }
  const { history, ...fields } = value
  const shapes = [WATCH_RECORD_KEYS, LEGACY_SCOPED_WATCH_RECORD_KEYS, SCOPED_WATCH_RECORD_KEYS]
  if (!shapes.some((keys) => hasExactKeys(fields, keys))) {
    return keysIssue
  }
  if (!validWatchHistory(history)) {
    return "history must name attempted plans with a feedback digest or null"
  }
  if (Object.hasOwn(value, "item") && (typeof value.item !== "string" || value.item === "")) {
    return "item must be a non-empty string"
  }
  if (
    Object.hasOwn(value, "tracker") &&
    (typeof value.tracker !== "string" || !DIGEST_PATTERN.test(value.tracker))
  ) {
    return "tracker must be a sha256 digest in hex"
  }
  if (typeof value.root !== "string" || value.root === "") {
    return "root must be a non-empty string"
  }
  if (typeof value.sessionId !== "string" || value.sessionId === "") {
    return "sessionId must be a non-empty string"
  }
  if (!isNonNegativeSafeInteger(value.startedAt)) {
    return "startedAt must be a whole number of at least 0"
  }
  return undefined
}

/**
 * The record that the watch of `checkout`'s repository is on, or undefined when there is none.
 * @throws {Error} When the record cannot be read as one: a damaged record is named, never taken as
 * a watch that is off.
 */
async function readWatchRecord(
  checkout: string,
  repository?: string,
): Promise<WatchRecord | undefined> {
  const path = watchRecordPath(repository ?? (await repositoryIdentity(checkout)))
  const text = await readBoundedStateFile(path, MAX_MODE_RECORD_BYTES)
  if (text === undefined) {
    return undefined
  }
  const value = parseJsonText(text)
  const issue = watchRecordIssue(value)
  if (issue !== undefined) {
    throw new Error(
      `the watch record at ${path} is unsound (${issue}); remove it to turn the watch off`,
    )
  }
  return value as WatchRecord
}

/** Record that the watch of `checkout`'s repository is on, so a plugin reload resumes it. */
async function writeWatchRecord(checkout: string, record: WatchRecord): Promise<void> {
  const path = watchRecordPath(await repositoryIdentity(checkout))
  await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const text = `${JSON.stringify(record)}\n`
  if (Buffer.byteLength(text) > MAX_MODE_RECORD_BYTES) {
    throw new Error("the watch record exceeds its size limit")
  }
  await writeFileAtomic(path, text, { mode: PRIVATE_FILE_MODE })
}

/** Record that the watch of `checkout`'s repository is off; a record already gone is no failure. */
async function removeWatchRecord(checkout: string, repository?: string): Promise<void> {
  const resolved = repository ?? (await repositoryIdentity(checkout))
  await rm(watchRecordPath(resolved), { force: true })
  await pruneControlDirectory(WATCH, resolved)
}

/**
 * The record of a watch that a plugin load in `root` resumes: one that is on for this checkout, is
 * registered by no live process, and was not asked to stop. A stop marker left by a process that
 * died before it could obey still counts: reaping removes its record before consuming the stop.
 * @throws {Error} When the watch's lock cannot be judged: a watch may be running, so none is
 * resumed, the record is kept and the cause is named.
 */
async function resumableWatchRecord(
  root: string,
  repository: string,
  guarded: boolean,
): Promise<WatchRecord | undefined> {
  const [listed] = await liveControls(WATCH, root, repository)
  if (listed?.lockError !== undefined) {
    throw new Error(registeredWatch(listed))
  }
  if (listed !== undefined) {
    return undefined
  }
  const record = await readWatchRecord(root, repository)
  if (record === undefined || record.root !== root) {
    return undefined
  }
  if (await pathPresent(controlStopPath(WATCH, repository, WATCH_TOKEN))) {
    if (!guarded) {
      return underModeGuard(WATCH_SPEC, repository, () =>
        resumableWatchRecord(root, repository, true),
      )
    }
    await removeWatchRecord(root, repository)
    return undefined
  }
  return record
}

async function resumableWatch(root: string): Promise<WatchRecord | undefined> {
  const repository = await repositoryIdentity(root)
  // Most loads have no watch here. Only its owning checkout needs to probe the lock.
  if ((await readWatchRecord(root, repository))?.root !== root) {
    return undefined
  }
  return resumableWatchRecord(root, repository, false)
}

export type { ModeTarget, WatchRecord, WatchScope, WatchStart }
export {
  AUTO_MODE,
  AUTO_MODE_OPERATION,
  AUTO_MODE_STOP_REASON,
  AUTO_MODE_TOKEN,
  autoModeKeptOut,
  isLegacyScopedWatch,
  liveAutoModes,
  liveModeAttempts,
  liveModes,
  MODE_LABELS,
  readWatchRecord,
  registeredWatchOf,
  removeWatchRecord,
  requestModeStop,
  requestWatchStop,
  resumableWatch,
  resumeWatchControl,
  startAutoModeControl,
  startWatchControl,
  underWatchGuard,
  unverifiedWatchText,
  WATCH,
  WATCH_STOP_REASON,
  watchIsLive,
  watchRecordPath,
  watchStopRequested,
  writeWatchRecord,
}
