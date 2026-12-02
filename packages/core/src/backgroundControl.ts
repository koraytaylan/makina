/**
 * Stop control for host-owned background work that is not a factory run: a plan approval, auto mode
 * and the watch. Each piece of work registers a lock naming its server process under the per-user
 * Makina state root (outside every repository), in a directory of its kind keyed by repository
 * identity, so every checkout of one repository sees the same work. A kill switch in any process
 * finds the live work there and writes a stop marker, which the work's own watcher turns into an
 * aborted signal. Factory runs keep their own markers under `.makina/factory/`.
 */
import { mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { parseLockOwner, pidIsLive } from "./checkpointLock.ts"
import { errorMessage, plainFailureCause } from "./errorMessage.ts"
import {
  isMissingFileError,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  pathPresent,
  unlessMissing,
} from "./fsPath.ts"
import { type CleanupFailure, runCleanupSteps } from "./gitWorktree.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { noop } from "./noop.ts"
import { isPlainRecord } from "./record.ts"
import { makinaStateHome, repoKey, repositoryIdentity } from "./stateHome.ts"

const STOP_POLL_INTERVAL_MS = 500
const LOCK_SUFFIX = ".lock"
const STOP_SUFFIX = ".stop"
/**
 * Bound on recreating the per-repository directory when another piece of work's dispose (or the
 * kill switch's reaping) removes it, empty, between its creation and this work's exclusive lock write.
 */
const LOCK_ATTEMPTS = 3

/** One kind of background work: where its locks live and how its stop and its end are worded. */
interface ControlKind {
  /** The directory of this kind under the state home. */
  readonly directory: string
  /** The abort reason recorded when a stop marker stops the work. */
  readonly stopReason: string
  /** What a stop request for work that is no longer registered is refused with. */
  readonly finished: string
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
  /** Receives each failed dispose step; dispose itself never rejects. */
  onCleanupFailure?: CleanupFailure
}

/** Lock owner state: running, absent from disk, or a process that no longer exists. */
type LockState = "live" | "vanished" | "dead"

/** The state of a lock, with the label it names when the lock is readable. */
interface ControlLock {
  state: LockState
  label?: string
}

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
  const repository = await repositoryIdentity(checkout)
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
  const poll = setInterval(() => {
    pathPresent(controlStopPath(kind, repository, token)).then(
      (present) => {
        if (present) {
          controller.abort(new Error(kind.stopReason))
        }
      },
      (error: unknown) =>
        controller.abort(
          new Error(`${kind.stopReason} (stop request unverifiable: ${plainFailureCause(error)})`, {
            cause: error,
          }),
        ),
    )
  }, pollIntervalMs)
  let disposed = false
  return {
    signal: controller.signal,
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
 * process and the work's label. Other work's cleanup removes the directory whenever it is empty, so
 * an ENOENT lock write recreates it, at most {@link LOCK_ATTEMPTS} times in all; any other failure,
 * including an existing lock, is rethrown at once. `afterDirectory` runs between the two steps and
 * exists only so tests can force that race deterministically.
 */
async function writeControlLock(
  kind: ControlKind,
  repository: string,
  work: { token: string; label: string },
  afterDirectory: () => Promise<void> = noopAsync,
): Promise<void> {
  const attempt = async (attemptsLeft: number): Promise<void> => {
    // Private, so other local users can neither list the work nor plant or remove markers.
    await mkdir(controlDir(kind, repository), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    await afterDirectory()
    try {
      await writeFile(
        lockPath(kind, repository, work.token),
        `${JSON.stringify({ pid: process.pid, at: Date.now(), label: work.label })}\n`,
        { flag: "wx", mode: PRIVATE_FILE_MODE },
      )
    } catch (error) {
      if (!isMissingFileError(error) || attemptsLeft <= 1) {
        throw error
      }
      await attempt(attemptsLeft - 1)
    }
  }
  await attempt(LOCK_ATTEMPTS)
}

function noopAsync(): Promise<void> {
  return Promise.resolve()
}

/**
 * The work of one kind whose lock names a live process, or whose lock cannot be judged; an
 * unverifiable lock fails toward stopping, so it never hides live work. A lock whose owner no longer
 * exists is reaped with its stop marker, so crashed work does not accumulate and a later reuse of
 * its pid cannot resurrect it. Work started from any checkout of `checkout`'s repository is listed.
 */
async function liveControls(kind: ControlKind, checkout: string): Promise<ControlTarget[]> {
  const repository = await repositoryIdentity(checkout)
  const entries = await unlessMissing(readdir(controlDir(kind, repository)), [])
  const tokens = entries
    .filter((entry) => entry.endsWith(LOCK_SUFFIX))
    .map((entry) => entry.slice(0, -LOCK_SUFFIX.length))
  const probed = await Promise.all(
    tokens.map(async (token): Promise<ControlTarget | undefined> => {
      try {
        const lock = await controlLockState(kind, repository, token)
        // Only the owner writes its lock, so a dead owner's lock can never again be live.
        if (lock.state === "dead") {
          await releaseControl(kind, repository, token, noop)
        }
        if (lock.state === "live") {
          return { token, label: lock.label }
        }
        return undefined
      } catch (error) {
        return { token, lockError: plainFailureCause(error) }
      }
    }),
  )
  return probed.filter((target): target is ControlTarget => target !== undefined)
}

/**
 * Write the stop marker for live work. The marker is written before the lock is checked: dispose
 * removes the lock before the marker, so a lock still present after the write guarantees the owner
 * either observes the marker or removes it, while an absent lock means the work already finished
 * and this request removes its own marker. No interleaving leaves an orphan marker behind. The work
 * may have started from any checkout of `checkout`'s repository.
 * @throws {Error} When the work's lock is gone, so finished work is never reported stopped, or with
 * the real cause when the lock's presence cannot be determined.
 */
async function requestControlStop(
  kind: ControlKind,
  checkout: string,
  token: string,
): Promise<void> {
  const repository = await repositoryIdentity(checkout)
  const finished = new Error(kind.finished)
  const marker = controlStopPath(kind, repository, token)
  try {
    await writeFile(marker, `${Date.now()}\n`, { mode: PRIVATE_FILE_MODE })
  } catch (error) {
    // The last work's dispose removed the per-repository directory.
    if (isMissingFileError(error)) {
      throw finished
    }
    throw error
  }
  // Only a provably absent lock is finished work; other stat failures propagate.
  if (await pathPresent(lockPath(kind, repository, token))) {
    return
  }
  await rm(marker, { force: true })
  await pruneControlDirectory(kind, repository)
  throw finished
}

/**
 * Remove `token`'s lock, then its stop marker: the lock goes first (see requestControlStop), and a
 * failed step never skips the next one. The per-repository directory is then pruned when nothing
 * else keeps it.
 */
async function releaseControl(
  kind: ControlKind,
  repository: string,
  token: string,
  onCleanupFailure: CleanupFailure,
): Promise<void> {
  await runCleanupSteps(
    [
      [
        `remove ${kind.directory} lock`,
        () => rm(lockPath(kind, repository, token), { force: true }),
      ],
      ["remove stop request", () => rm(controlStopPath(kind, repository, token), { force: true })],
    ],
    onCleanupFailure,
  )
  await pruneControlDirectory(kind, repository)
}

/** Leave no empty per-repository directory behind; other work's lock or record keeps it. */
function pruneControlDirectory(kind: ControlKind, repository: string): Promise<void> {
  return rmdir(controlDir(kind, repository)).catch(noop)
}

/** The lock's label when it is a record carrying a string label, else undefined. */
function plainLockLabel(lock: unknown): string | undefined {
  if (!isPlainRecord(lock) || typeof lock.label !== "string") {
    return undefined
  }
  const { label } = lock
  return label
}

/**
 * Whether a lock names a running process, has vanished, or names a process that no longer exists,
 * and the label it records.
 * @throws {Error} When the lock's owner cannot be parsed or probed.
 */
async function controlLockState(
  kind: ControlKind,
  repository: string,
  token: string,
): Promise<ControlLock> {
  const path = lockPath(kind, repository, token)
  const text = await unlessMissing(readFile(path, "utf8"))
  if (text === undefined) {
    return { state: "vanished" }
  }
  const owner = parseLockOwner(text)
  if ("parseError" in owner) {
    throw new Error(`cannot parse ${path}: ${errorMessage(owner.parseError)}`, {
      cause: owner.parseError,
    })
  }
  if (!("pid" in owner)) {
    throw new Error(`cannot determine the owner of ${path}`)
  }
  // The text parsed as JSON above, so it parses again.
  const lock = parseJsonText(text)
  const label = plainLockLabel(lock)
  if (pidIsLive(owner.pid)) {
    return { state: "live", label }
  }
  return { state: "dead", label }
}

export type { BackgroundControl, ControlKind, ControlOptions, ControlTarget }
export {
  controlDir,
  controlStopPath,
  liveControls,
  pruneControlDirectory,
  requestControlStop,
  startControl,
  writeControlLock,
}
