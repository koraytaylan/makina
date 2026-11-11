import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import {
  admissionLockPath,
  runLockPath,
  selfRepairLockPath,
  slugDir,
  stopRequestPath,
} from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import { parseJsonTextOrError } from "./jsonSpans.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"

const LOCK_STALE_MINUTES = 30

const MILLISECONDS_PER_MINUTE = 60_000

const LOCK_STALE_MS = LOCK_STALE_MINUTES * MILLISECONDS_PER_MINUTE

/** Signals an active lock owner or competing lock acquisition; callers must not start a run. */
class LockHeldError extends Error {}

/** Remove a previous stop marker before resuming; a missing marker is harmless. */
async function clearStopRequest(root: string, slug: string): Promise<void> {
  await rm(stopRequestPath(root, slug), { force: true })
}

/**
 * Acquire a token-owned run lock, refusing live owners or competing acquisitions.
 * The returned asynchronous release is idempotent and never removes another owner's lock.
 * @throws {LockHeldError} When a run or lock acquisition already appears active.
 */
async function acquireLock(root: string, slug: string): Promise<() => Promise<void>> {
  const dir = slugDir(root, slug)
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const lockPath = runLockPath(root, slug)
  const guard = join(dir, "lock.guard")
  await mkdir(guard).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") {
      throw new LockHeldError(
        `lock acquisition is active for '${slug}'; if it crashed, remove ${guard}`,
      )
    }
    throw error
  })
  const token = crypto.randomUUID()
  try {
    if (await runLockIsLive(root, slug)) {
      throw new LockHeldError(
        `a makina run appears active for plan '${slug}'; if it crashed, remove ${lockPath}`,
      )
    }
    // No live run owns the lock, so any marker is a leftover unless an automatic
    // repair or a start being admitted, which take this lock for their recovery and
    // run, is the marker's target (an admission cleared leftovers when it began);
    // clear it before the lock becomes visible so a stop requested against this
    // run always survives.
    if (!(await markerHasLiveTarget(root, slug))) {
      await clearStopRequest(root, slug)
    }
    await rm(lockPath, { force: true })
    await writeFile(lockPath, `${JSON.stringify({ pid: process.pid, at: Date.now(), token })}\n`, {
      flag: "wx",
      mode: PRIVATE_FILE_MODE,
    })
  } finally {
    await rm(guard, { recursive: true })
  }
  let released = false
  return async () => {
    if (released) {
      return
    }
    released = true
    const owner = await readFile(lockPath, "utf8").catch(() => "")
    if (owner.includes(token)) {
      await rm(lockPath, { force: true })
    }
  }
}

/**
 * A lock file's owner: its valid pid, the JSON parse failure, or content that parses
 * but names no positive safe-integer pid. Callers keep the parse/ownerless
 * difference to explain exactly why an owner cannot be determined.
 */
type LockOwner = { pid: number } | { parseError: unknown } | { ownerless: true }

/** Parse a lock file's JSON owner record; the single owner-pid validation rule. */
function parseLockOwner(text: string): LockOwner {
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed) {
    return { parseError: parsed.error }
  }
  const owner = parsed.value
  let pid: unknown
  if (isPlainRecord(owner)) {
    ;({ pid } = owner)
  } else {
    pid = undefined
  }
  if (!isPositiveSafeInteger(pid)) {
    return { ownerless: true }
  }
  return { pid }
}

/**
 * A lock naming a valid owner pid is live exactly while that process exists, including
 * a process owned by another user (`EPERM`), whatever the lock's age: a crashed owner
 * releases it immediately and a live owner never expires because a long task exceeded
 * the stale age. A lock without a parsable owner is live while younger than the stale
 * age, because its owner may still be writing it.
 * @throws {LockHeldError} Always for a lock at or past the stale age with no parsable owner
 *   pid, naming whether its JSON failed to parse or it names no valid pid, so callers fail closed.
 */
function runLockIsLive(root: string, slug: string): Promise<boolean> {
  return lockIsLive(runLockPath(root, slug))
}

/** Whether a failed run's automatic repair holds its lock, judged as {@link runLockIsLive} judges a run lock. */
function selfRepairIsLive(root: string, slug: string): Promise<boolean> {
  return lockIsLive(selfRepairLockPath(root, slug))
}

/** Whether a stop marker may target a live automatic repair or admission rather than be a leftover. */
async function markerHasLiveTarget(root: string, slug: string): Promise<boolean> {
  const live = await Promise.all([
    selfRepairIsLive(root, slug).catch(() => true),
    admissionIsLive(root, slug).catch(() => true),
  ])
  return live.includes(true)
}

/** Whether a start of the plan is being admitted, judged as {@link runLockIsLive} judges a run lock. */
function admissionIsLive(root: string, slug: string): Promise<boolean> {
  return lockIsLive(admissionLockPath(root, slug))
}

/**
 * Whether a stop can reach the plan: its run, its automatic repair or its admission is live.
 * A lock whose liveness cannot be decided may still belong to either, so it
 * counts as stoppable.
 */
async function runIsStoppable(root: string, slug: string): Promise<boolean> {
  const live = await Promise.all([
    runLockIsLive(root, slug).catch(() => true),
    selfRepairIsLive(root, slug).catch(() => true),
    admissionIsLive(root, slug).catch(() => true),
  ])
  return live.includes(true)
}

/**
 * Hold the admission lock of a plan's start until the returned release, so a second start and the
 * dashboard see the start before its run lock exists; the release removes only this holder's lock.
 * @throws {LockHeldError} When another start of the plan is being admitted.
 */
async function acquireAdmissionLock(root: string, slug: string): Promise<() => Promise<void>> {
  if (await runLockIsLive(root, slug).catch(() => true)) {
    throw new LockHeldError(`a makina run appears active for plan '${slug}'`)
  }
  const release = await acquireOwnedLock(
    admissionLockPath(root, slug),
    { root, slug },
    { message: `a start of plan '${slug}' is already being admitted`, isLive: admissionIsLive },
  )
  // A marker left before this start began is a leftover unless an automatic repair is its target;
  // one sent from here on targets this start and survives its run lock.
  if (!(await selfRepairIsLive(root, slug).catch(() => true))) {
    await clearStopRequest(root, slug)
  }
  return release
}

/**
 * Hold the automatic-repair lock of a failed run until the returned release;
 * the release removes only this holder's lock.
 * @throws {LockHeldError} When another automatic repair of the plan is live.
 */
async function acquireSelfRepairLock(root: string, slug: string): Promise<() => Promise<void>> {
  return await acquireOwnedLock(
    selfRepairLockPath(root, slug),
    { root, slug },
    { message: `an automatic repair appears active for plan '${slug}'`, isLive: selfRepairIsLive },
  )
}

/** Write a pid- and token-owned lock at `path` unless `isLive` finds one; the release removes only this holder's lock. */
async function acquireOwnedLock(
  path: string,
  where: { root: string; slug: string },
  held: { message: string; isLive: (root: string, slug: string) => Promise<boolean> },
): Promise<() => Promise<void>> {
  const { root, slug } = where
  const heldMessage = held.message
  if (await held.isLive(root, slug)) {
    throw new LockHeldError(`${heldMessage}; if it crashed, remove ${path}`)
  }
  const token = crypto.randomUUID()
  await mkdir(slugDir(root, slug), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await writeFileAtomic(path, `${JSON.stringify({ pid: process.pid, at: Date.now(), token })}\n`)
  return async () => {
    const owner = await readFile(path, "utf8").catch(() => "")
    if (owner.includes(token)) {
      await rm(path, { force: true })
    }
  }
}

async function lockIsLive(path: string): Promise<boolean> {
  const info = await unlessMissing(stat(path))
  if (!info) {
    return false
  }
  const text = await unlessMissing(readFile(path, "utf8"))
  // The owner may release the lock between the stat and the read.
  if (text === undefined) {
    return false
  }
  const owner = parseLockOwner(text)
  if ("pid" in owner) {
    return pidIsLive(owner.pid)
  }
  if (Date.now() - info.mtimeMs < LOCK_STALE_MS) {
    return true
  }
  if ("parseError" in owner) {
    throw new LockHeldError(
      `refused: cannot parse owner of ${path} (${errorMessage(owner.parseError)}); if no run is active, remove it`,
      { cause: owner.parseError },
    )
  }
  throw new LockHeldError(
    `refused: cannot determine owner of ${path}; if no run is active, remove it`,
  )
}

/**
 * Whether a process with this pid exists: `EPERM` (another user's process) counts as
 * live, `ESRCH` as dead, and any other probe error is rethrown so callers fail closed.
 */
function pidIsLive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === "EPERM") {
      return true
    }
    if (code === "ESRCH") {
      return false
    }
    throw error
  }
}

export {
  acquireAdmissionLock,
  acquireLock,
  acquireSelfRepairLock,
  admissionIsLive,
  clearStopRequest,
  LOCK_STALE_MS,
  LockHeldError,
  parseLockOwner,
  pidIsLive,
  runIsStoppable,
  runLockIsLive,
  selfRepairIsLive,
}
