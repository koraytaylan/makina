/**
 * Kill-switch control for plan approvals running as host-owned background
 * work. Each approval registers a lock naming its server process under the
 * per-user Makina state root (outside every repository), keyed by repository
 * identity so every checkout of one repository sees the same approvals; the TUI kill switch
 * finds live approvals there and writes a stop marker that the approval's
 * watcher turns into an aborted signal, so the proof run unwinds and nothing
 * lands. Factory runs keep their own markers under `.makina/factory/`.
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

const APPROVAL_STOP_POLL_INTERVAL_MS = 500
const LOCK_SUFFIX = ".lock"
const STOP_SUFFIX = ".stop"
/**
 * Bound on recreating the per-repository directory when a concurrent approval's
 * dispose (or the kill switch's reaping) removes it, empty, between its creation
 * and this approval's exclusive lock write.
 */
const APPROVAL_LOCK_ATTEMPTS = 3
/** Abort reason recorded when the kill switch stops an approval. */
const APPROVAL_STOP_REASON = "plan approval stopped by the Makina kill switch"

/**
 * A running approval the kill switch can stop. `label` names the plan branch or
 * draft the approval was started for, read from its lock; it is absent when the lock
 * cannot be read, and `lockError` then marks that lock as unverifiable.
 */
interface ApprovalStopTarget {
  token: string
  label?: string
  lockError?: string
}

/** The state of an approval lock, with the label it names when the lock is readable. */
interface ApprovalLock {
  state: ApprovalLockState
  label?: string
}

/** A registered approval's cancellation signal and its release. */
interface ApprovalControl {
  /** Aborted by the kill switch's stop marker or by the parent signal. */
  signal: AbortSignal
  /** Stop watching and remove this approval's lock and marker; idempotent. */
  dispose: () => Promise<void>
}

/**
 * Directory holding live approval locks and stop markers for the repository
 * identified by `repository` (see {@link repositoryIdentity}), shared by all of
 * its checkouts.
 */
function approvalControlDir(repository: string): string {
  return join(makinaStateHome(), "approval", repoKey(repository))
}

function lockPath(repository: string, token: string): string {
  return join(approvalControlDir(repository), `${token}${LOCK_SUFFIX}`)
}

/** Stop marker for one approval in `repository`; its watcher aborts the approval once it appears. */
function approvalStopPath(repository: string, token: string): string {
  return join(approvalControlDir(repository), `${token}${STOP_SUFFIX}`)
}

/** Tuning and diagnostics for one approval's control. */
interface ApprovalControlOptions {
  /** Interval between stop-marker probes. */
  pollIntervalMs?: number
  /** Receives each failed dispose step; dispose itself never rejects. */
  onCleanupFailure?: CleanupFailure
}

/**
 * Register an approval started in `checkout` under its repository identity
 * and watch for its stop marker. The returned signal aborts when the kill switch
 * requests a stop or the parent signal aborts; callers must dispose the control
 * once the approval settles. Dispose always resolves, so a cleanup failure never
 * replaces the approval's own outcome; each failed step goes to `onCleanupFailure`.
 * `label` names the approval for the person (its plan branch or draft) in stop outcomes;
 * the random token identifies it only internally.
 */
async function startApprovalControl(
  checkout: string,
  parent: AbortSignal,
  label: string,
  options: ApprovalControlOptions = {},
): Promise<ApprovalControl> {
  const { pollIntervalMs = APPROVAL_STOP_POLL_INTERVAL_MS, onCleanupFailure = noop } = options
  const repository = await repositoryIdentity(checkout)
  const token = crypto.randomUUID()
  await writeApprovalLock(repository, token, label)
  const controller = new AbortController()
  const onParentAbort = (): void => controller.abort(parent.reason)
  if (parent.aborted) {
    onParentAbort()
  } else {
    parent.addEventListener("abort", onParentAbort, { once: true })
  }
  // Only a provably absent marker means "no stop"; an unreadable one fails toward stopping.
  const poll = setInterval(() => {
    pathPresent(approvalStopPath(repository, token)).then(
      (present) => {
        if (present) {
          controller.abort(new Error(APPROVAL_STOP_REASON))
        }
      },
      (error: unknown) =>
        controller.abort(
          new Error(
            `${APPROVAL_STOP_REASON} (stop request unverifiable: ${plainFailureCause(error)})`,
            {
              cause: error,
            },
          ),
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
      await releaseApproval(repository, token, onCleanupFailure)
    },
  }
}

/**
 * Create `repository`'s directory and exclusively write `token`'s lock naming this
 * process and the approval `label`. Another approval's cleanup removes the directory
 * whenever it is empty, so an ENOENT lock write recreates it, at most
 * {@link APPROVAL_LOCK_ATTEMPTS} times in all; any other failure, including an
 * existing lock, is rethrown at once. `afterDirectory` runs between the two steps
 * and exists only so tests can force that race deterministically.
 */
async function writeApprovalLock(
  repository: string,
  token: string,
  label: string,
  afterDirectory: () => Promise<void> = noopAsync,
): Promise<void> {
  const attempt = async (attemptsLeft: number): Promise<void> => {
    // Private, so other local users can neither list approvals nor plant or remove markers.
    await mkdir(approvalControlDir(repository), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    await afterDirectory()
    try {
      await writeFile(
        lockPath(repository, token),
        `${JSON.stringify({ pid: process.pid, at: Date.now(), label })}\n`,
        { flag: "wx", mode: PRIVATE_FILE_MODE },
      )
    } catch (error) {
      if (!isMissingFileError(error) || attemptsLeft <= 1) {
        throw error
      }
      await attempt(attemptsLeft - 1)
    }
  }
  await attempt(APPROVAL_LOCK_ATTEMPTS)
}

function noopAsync(): Promise<void> {
  return Promise.resolve()
}

/** Lock owner state: running, absent from disk, or a process that no longer exists. */
type ApprovalLockState = "live" | "vanished" | "dead"

/**
 * Approvals whose lock names a live process, or whose lock cannot be judged;
 * an unverifiable lock fails toward stopping, so it never hides a live approval.
 * A lock whose owner no longer exists is reaped with its stop marker, so crashed
 * approvals do not accumulate and a later reuse of their pid cannot resurrect them.
 * Approvals started from any checkout of `checkout`'s repository are listed.
 */
async function liveApprovals(checkout: string): Promise<ApprovalStopTarget[]> {
  const repository = await repositoryIdentity(checkout)
  const entries = await unlessMissing(readdir(approvalControlDir(repository)), [])
  const tokens = entries
    .filter((entry) => entry.endsWith(LOCK_SUFFIX))
    .map((entry) => entry.slice(0, -LOCK_SUFFIX.length))
  const probed = await Promise.all(
    tokens.map(async (token): Promise<ApprovalStopTarget | undefined> => {
      try {
        const lock = await approvalLockState(repository, token)
        // Only the owner writes its lock, so a dead owner's lock can never again be live.
        if (lock.state === "dead") {
          await releaseApproval(repository, token, noop)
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
  return probed.filter((target): target is ApprovalStopTarget => target !== undefined)
}

/**
 * Write the stop marker for a live approval. The marker is written before the lock
 * is checked: dispose removes the lock before the marker, so a lock still present
 * after the write guarantees the owner either observes the marker or removes it,
 * while an absent lock means the approval already finished and this request
 * removes its own marker. No interleaving leaves an orphan marker behind. The
 * approval may have started from any checkout of `checkout`'s repository.
 * @throws {Error} When the approval's lock is gone, so a finished approval is never reported
 * stopped, or with the real cause when the lock's presence cannot be determined.
 */
async function requestApprovalStop(checkout: string, token: string): Promise<void> {
  const repository = await repositoryIdentity(checkout)
  const finished = new Error("the plan approval already finished")
  const marker = approvalStopPath(repository, token)
  try {
    await writeFile(marker, `${Date.now()}\n`, { mode: PRIVATE_FILE_MODE })
  } catch (error) {
    // The last approval's dispose removed the per-repository directory.
    if (isMissingFileError(error)) {
      throw finished
    }
    throw error
  }
  // Only a provably absent lock is a finished approval; other stat failures propagate.
  if (await pathPresent(lockPath(repository, token))) {
    return
  }
  await rm(marker, { force: true })
  await pruneApprovalDirectory(repository)
  throw finished
}

/**
 * Remove `token`'s lock, then its stop marker: the lock goes first (see
 * requestApprovalStop), and a failed step never skips the next one. The
 * per-repository directory is then pruned when no other approval keeps it.
 */
async function releaseApproval(
  repository: string,
  token: string,
  onCleanupFailure: CleanupFailure,
): Promise<void> {
  await runCleanupSteps(
    [
      ["remove approval lock", () => rm(lockPath(repository, token), { force: true })],
      ["remove stop request", () => rm(approvalStopPath(repository, token), { force: true })],
    ],
    onCleanupFailure,
  )
  await pruneApprovalDirectory(repository)
}

/** Leave no empty per-repository directory behind; another live approval's lock keeps it. */
function pruneApprovalDirectory(repository: string): Promise<void> {
  return rmdir(approvalControlDir(repository)).catch(noop)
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
 * Whether an approval lock names a running process, has vanished, or names a
 * process that no longer exists, and the approval label it records.
 * @throws {Error} When the lock's owner cannot be parsed or probed.
 */
async function approvalLockState(repository: string, token: string): Promise<ApprovalLock> {
  const path = lockPath(repository, token)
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

export type { ApprovalControl }
export {
  APPROVAL_STOP_REASON,
  approvalControlDir,
  approvalStopPath,
  liveApprovals,
  requestApprovalStop,
  startApprovalControl,
  writeApprovalLock,
}
