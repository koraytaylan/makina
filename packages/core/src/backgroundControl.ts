/**
 * Stop control for host-owned background work that is not a factory run: a plan approval, auto mode
 * and the watch. Each piece of work registers a lock naming its server process under the per-user
 * Makina state root (outside every repository), in a directory of its kind keyed by repository
 * identity, so every checkout of one repository sees the same work. A kill switch in any process
 * finds the live work there and writes a stop marker, which the work's own watcher turns into an
 * aborted signal. Factory runs keep their own markers under `.makina/factory/`.
 */
import { mkdir, readdir, rm, rmdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"
import { ownerlessLockCause } from "./checkpointLock.ts"
import {
  type ControlLock,
  controlLockState,
  lockFailureCause,
  underControlGuard,
} from "./controlLockState.ts"
import { plainFailureCause } from "./errorMessage.ts"
import {
  isMissingFileError,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  pathPresent,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import { type CleanupFailure, runCleanupSteps } from "./gitWorktree.ts"
import { noop } from "./noop.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "./stateHome.ts"

const STOP_POLL_INTERVAL_MS = 500
const LOCK_SUFFIX = ".lock"
const STOP_SUFFIX = ".stop"
/**
 * Bound on recreating the per-repository directory when another piece of work's dispose (or the
 * kill switch's reaping) removes it, empty, between its creation and this work's exclusive lock write.
 */
const LOCK_ATTEMPTS = 3
/** A lock that is no longer on disk. */
const VANISHED: ControlLock = { state: "vanished" }

/** One kind of background work: where its locks live and how its stop and its end are worded. */
interface ControlKind {
  /** The directory of this kind under the state home. */
  readonly directory: string
  /** The abort reason recorded when a stop marker stops the work. */
  readonly stopReason: string
  /** What a stop request for work that is no longer registered is refused with. */
  readonly finished: string
  /** Record to remove before consuming a stop of work that otherwise resumes after a crash. */
  readonly resumeRecord?: (repository: string, token: string) => string | undefined
  /** Clear work-specific observations before a token is reused and while disposing its owner. */
  readonly clearObservation?: (
    kind: ControlKind,
    repository: string,
    token: string,
  ) => Promise<void>
}

/**
 * Registered work a kill switch can stop. `label` names it for the person, read from its lock; it is
 * absent when the lock names none or cannot be read, and `lockError` then marks the lock unverifiable.
 */
interface ControlTarget {
  token: string
  label?: string
  lockError?: string
}

/** Registered work's cancellation signal and its release. */
interface BackgroundControl {
  /** Aborted by the stop marker or by the parent signal. */
  signal: AbortSignal
  /** Probe the marker now and report cancellation without waiting for the next poll. */
  checkStop: () => Promise<boolean>
  /** Stop watching and remove this work's lock and marker; idempotent. */
  dispose: () => Promise<void>
}

/** What one registration names, and its tuning and diagnostics. */
interface ControlOptions {
  /** Names the work for the person in stop outcomes; the token identifies it only internally. */
  label: string
  /** The lock's name; a fixed one makes the work exclusive in its repository. Random by default. */
  token?: string
  /** Interval between stop-marker probes. */
  pollIntervalMs?: number
  /** Pre-resolved repository identity when the caller already computed it. */
  readonly repository?: string
  /** Receives each failed dispose step; dispose itself never rejects. */
  onCleanupFailure?: CleanupFailure
}

/** A point a stop request has passed: its first look at the lock, or the write of its marker. */
type StopStep = "looked" | "marked"

/**
 * Directory holding one kind's live locks and stop markers for the repository identified by
 * `repository` (see {@link repositoryIdentity}), shared by all of its checkouts.
 */
function controlDir(kind: ControlKind, repository: string): string {
  return join(makinaStateHome(), kind.directory, repoKey(repository))
}

function lockPath(kind: ControlKind, repository: string, token: string): string {
  return join(controlDir(kind, repository), `${token}${LOCK_SUFFIX}`)
}

/** Stop marker for one piece of work in `repository`; its watcher aborts the work once it appears. */
function controlStopPath(kind: ControlKind, repository: string, token: string): string {
  return join(controlDir(kind, repository), `${token}${STOP_SUFFIX}`)
}

/**
 * Register work started in `checkout` under its repository identity and watch for its stop marker.
 * The returned signal aborts when a kill switch requests a stop or the parent signal aborts; callers
 * must dispose the control once the work settles. Dispose always resolves, so a cleanup failure
 * never replaces the work's own outcome; each failed step goes to `onCleanupFailure`.
 * @throws {Error} When the lock cannot be written, including an `EEXIST` for a fixed token whose
 * work is already registered.
 */
async function startControl(
  kind: ControlKind,
  checkout: string,
  parent: AbortSignal,
  options: ControlOptions,
): Promise<BackgroundControl> {
  const { pollIntervalMs = STOP_POLL_INTERVAL_MS, onCleanupFailure = noop } = options
  const repository = options.repository ?? (await repositoryIdentity(checkout))
  const token = options.token ?? crypto.randomUUID()
  await writeControlLock(kind, repository, { token, label: options.label })
  const controller = new AbortController()
  const onParentAbort = (): void => controller.abort(parent.reason)
  if (parent.aborted) {
    onParentAbort()
  } else {
    parent.addEventListener("abort", onParentAbort, { once: true })
  }
  // Only a provably absent marker means "no stop"; an unreadable one fails toward stopping.
  const checkStop = async (): Promise<boolean> => {
    try {
      if (await pathPresent(controlStopPath(kind, repository, token))) {
        controller.abort(new Error(kind.stopReason))
      }
    } catch (error) {
      controller.abort(
        new Error(`${kind.stopReason} (stop request unverifiable: ${plainFailureCause(error)})`, {
          cause: error,
        }),
      )
    }
    return controller.signal.aborted
  }
  const poll = setInterval(checkStop, pollIntervalMs)
  let disposed = false
  return {
    signal: controller.signal,
    checkStop,
    dispose: async () => {
      if (disposed) {
        return
      }
      disposed = true
      clearInterval(poll)
      parent.removeEventListener("abort", onParentAbort)
      await releaseControl(kind, repository, token, onCleanupFailure)
    },
  }
}

/**
 * Create `repository`'s directory and exclusively write the lock of `work.token`, naming this
 * process and the work's label. The write creates the lock and then fills it, so the lock's guard
 * is held for both: a look that reads the lock between the two finds no owner, judges it again
 * under the guard, which it gets once the lock is filled, and so never calls it unverifiable. Other
 * work's cleanup removes the directory whenever it is empty, so an ENOENT lock write recreates it,
 * at most {@link LOCK_ATTEMPTS} times in all; any other failure, including an existing lock, is
 * rethrown at once. When no lock is on disk for the token, a stop marker left for it is removed first
 * (a marker beside a lock that exists may be a stop of live work, and is kept, the create failing
 * with `EEXIST`). `afterDirectory` runs between the two steps and exists only so tests can force
 * that race deterministically.
 * @throws {LockHeldError} When the lock's guard stays held by another process.
 */
async function writeControlLock(
  kind: ControlKind,
  repository: string,
  work: { token: string; label: string },
  afterDirectory: () => Promise<void> = noopAsync,
): Promise<void> {
  const directory = controlDir(kind, repository)
  const lock = lockPath(kind, repository, work.token)
  const attempt = async (attemptsLeft: number): Promise<void> => {
    // Private, so other local users can neither list the work nor plant or remove markers.
    await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    await afterDirectory()
    if (!(await pathPresent(lock))) {
      await rm(controlStopPath(kind, repository, work.token), { force: true })
      await kind.clearObservation?.(kind, repository, work.token)
    }
    try {
      const owner = { pid: process.pid, at: Date.now(), label: work.label }
      await writeFile(lock, `${JSON.stringify(owner)}\n`, { flag: "wx", mode: PRIVATE_FILE_MODE })
    } catch (error) {
      if (!isMissingFileError(error) || attemptsLeft <= 1) {
        throw error
      }
      await attempt(attemptsLeft - 1)
    }
  }
  // The guard is placed beside the per-repository directory, in the one above it, which stays.
  await mkdir(dirname(directory), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await underControlGuard(lock, () => attempt(LOCK_ATTEMPTS))
}

function noopAsync(): Promise<void> {
  return Promise.resolve()
}

/**
 * The work of one kind whose lock names a live process, or whose lock cannot be judged; an
 * unverifiable lock fails toward stopping, so it never hides live work. A lock whose owner no longer
 * exists is reaped with its stop marker, so crashed work does not accumulate and a later reuse of
 * its pid cannot resurrect it. A lock that names a dead owner or none is judged again under its
 * guard, which waits for another look's reaping and for a registration still filling the lock, so
 * looks made at once agree; only a lock that holds no owner under the held guard, or a guard that
 * stays held, leaves the lock unverifiable. Work started from any checkout of `checkout`'s
 * repository is listed.
 */
async function liveControls(
  kind: ControlKind,
  checkout: string,
  repository?: string,
): Promise<ControlTarget[]> {
  const resolvedRepository = repository ?? (await repositoryIdentity(checkout))
  const entries = await unlessMissing(readdir(controlDir(kind, resolvedRepository)), [])
  const tokens = entries
    .filter((entry) => entry.endsWith(LOCK_SUFFIX))
    .map((entry) => entry.slice(0, -LOCK_SUFFIX.length))
  const probed = await Promise.all(
    tokens.map(async (token): Promise<ControlTarget | undefined> => {
      const path = lockPath(kind, resolvedRepository, token)
      try {
        let lock = await controlLockState(path)
        if (lock.state === "dead" || lock.state === "ownerless") {
          lock = await reapDeadControl(kind, resolvedRepository, token)
        }
        if (lock.state === "live") {
          return { token, label: lock.label }
        }
        if (lock.state === "ownerless") {
          return { token, lockError: ownerlessLockCause(path) }
        }
        return undefined
      } catch (error) {
        return { token, lockError: lockFailureCause(error) }
      }
    }),
  )
  return probed.filter((target): target is ControlTarget => target !== undefined)
}

/**
 * Write the stop marker for live work. Work whose lock is provably gone is refused before anything
 * is written. From then on a lock that goes says the work ended since that look, on this very
 * request or on its own, and that end is no refusal: the owner can observe the marker and finish
 * before the lock is looked at again. Once the marker is written a lock still present guarantees
 * the owner either observes the marker or removes it, since dispose removes the lock before the
 * marker; with the lock gone this request removes its own marker, in case the owner's dispose ran
 * before it was written. No interleaving leaves an orphan marker behind. The work may have started
 * from any checkout of `checkout`'s repository. `reached` is told each step as it is passed and
 * exists only so tests can force those ends deterministically.
 * @throws {Error} When the work's lock was gone before the request, so finished work is never
 * reported stopped, or with the real cause when the lock's presence cannot be determined.
 */
async function requestControlStop(
  kind: ControlKind,
  checkout: string,
  token: string,
  reached: (step: StopStep) => Promise<void> = noopAsync,
): Promise<void> {
  const repository = await repositoryIdentity(checkout)
  const lock = lockPath(kind, repository, token)
  // Only a provably absent lock is finished work. One whose presence cannot be told is no such
  // proof: the marker is still written, so an owner that exists observes the stop, and the look
  // after it reports the real cause.
  if (!(await pathPresent(lock).catch(() => true))) {
    await pruneControlDirectory(kind, repository)
    throw new Error(kind.finished)
  }
  await reached("looked")
  const marker = controlStopPath(kind, repository, token)
  try {
    await writeFileAtomic(marker, `${Date.now()}\n`, { mode: PRIVATE_FILE_MODE })
  } catch (error) {
    // The work's dispose removed the per-repository directory since the look: it ended on its own.
    if (isMissingFileError(error)) {
      return
    }
    throw error
  }
  // A dead owner can be reaped during the write. Retire its record even if that reaper
  // already consumed the marker. An owner still saving history is checked again at release.
  const record = kind.resumeRecord?.(repository, token)
  if (record !== undefined) {
    await rm(record, { force: true })
  }
  await reached("marked")
  if (await pathPresent(lock)) {
    return
  }
  await rm(marker, { force: true })
  await pruneControlDirectory(kind, repository)
}

/**
 * Judge the lock of `token` again under its guard, remove it with its stop marker when it names a
 * dead owner, and answer the lock as it then stands. A fixed token's lock path is reused by the
 * next registration, so the lock is removed only while it still names a dead owner under the guard
 * every reaper and registration of it holds: a lock registered since the first judgement is never
 * removed, because no registration can replace a lock still on disk, and is answered as live.
 * @throws {LockHeldError} When the guard stays held by another process, naming it and what frees it.
 */
async function reapDeadControl(
  kind: ControlKind,
  repository: string,
  token: string,
): Promise<ControlLock> {
  const lock = lockPath(kind, repository, token)
  const judged = await underControlGuard(lock, async (): Promise<ControlLock> => {
    const found = await controlLockState(lock)
    if (found.state !== "dead") {
      return found
    }
    await removeControlFiles(kind, repository, token)
    return VANISHED
  })
  await pruneControlDirectory(kind, repository)
  return judged
}

/**
 * Remove `token`'s lock, then its stop marker, and prune the per-repository directory when nothing
 * else keeps it.
 */
async function releaseControl(
  kind: ControlKind,
  repository: string,
  token: string,
  onCleanupFailure: CleanupFailure,
): Promise<void> {
  if (kind.resumeRecord?.(repository, token) === undefined) {
    await removeControlFiles(kind, repository, token, onCleanupFailure)
  } else {
    await underControlGuard(lockPath(kind, repository, token), async () => {
      await removeControlFiles(kind, repository, token, onCleanupFailure)
    }).catch((error: unknown) => onCleanupFailure("release the stopped work", error))
  }
  await pruneControlDirectory(kind, repository)
}

/**
 * Clear the observation before releasing its token, then remove the lock and its stop marker. A
 * failed step never skips the next one.
 */
async function removeControlFiles(
  kind: ControlKind,
  repository: string,
  token: string,
  onCleanupFailure?: CleanupFailure,
): Promise<void> {
  const marker = controlStopPath(kind, repository, token)
  const record = kind.resumeRecord?.(repository, token)
  let clearMarker = record === undefined
  try {
    if (record !== undefined && (await pathPresent(marker))) {
      await rm(record, { force: true })
      clearMarker = true
    }
  } catch (error) {
    // A reaper leaves both files for retry. A disposing owner must also release its live lock.
    if (onCleanupFailure === undefined) {
      throw error
    }
    onCleanupFailure("remove the stopped watch's record", error)
  }
  await runCleanupSteps(
    [
      ["clear the activity record", async () => kind.clearObservation?.(kind, repository, token)],
      [
        `remove ${kind.directory} lock`,
        () => rm(lockPath(kind, repository, token), { force: true }),
      ],
      [
        "remove stop request",
        async () => {
          if (clearMarker) {
            await rm(marker, { force: true })
          }
        },
      ],
    ],
    onCleanupFailure ?? noop,
  )
}

/** Leave no empty per-repository directory behind; other work's lock or record keeps it. */
function pruneControlDirectory(kind: ControlKind, repository: string): Promise<void> {
  return rmdir(controlDir(kind, repository)).catch(noop)
}

export type { BackgroundControl, ControlKind, ControlOptions, ControlTarget, StopStep }
export {
  controlDir,
  controlStopPath,
  liveControls,
  pruneControlDirectory,
  requestControlStop,
  startControl,
  writeControlLock,
}
