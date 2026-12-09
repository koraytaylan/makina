/**
 * Whether the lock of one piece of background work (see `backgroundControl.ts`) names a process
 * that still runs, the label it records for the person, the guard its registration and every
 * judgement that may change it hold, and why a lock could not be judged.
 */
import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { LockHeldError, parseLockOwner, pidIsLive, underLockGuard } from "./checkpointLock.ts"
import { plainFailureCause } from "./errorMessage.ts"
import { unlessMissing } from "./fsPath.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { GUARD_SUFFIX } from "./lockGuard.ts"
import { isPlainRecord } from "./record.ts"

/**
 * Lock owner state: running, absent from disk, a process that no longer exists, or no owner at all.
 * A lock read outside its guard holds no owner while its registration, which creates it and then
 * fills it, is between the two; read under the guard, it holds none for good.
 */
type LockState = "live" | "vanished" | "dead" | "ownerless"

/** The state of a lock, with the label it names when the lock is readable. */
interface ControlLock {
  state: LockState
  label?: string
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
 * Whether the lock at `path` names a running process, has vanished, names a process that no longer
 * exists, or names none (it does not parse, or parses without a valid pid), and the label it records.
 * @throws {Error} When the lock cannot be read or its owner cannot be probed.
 */
async function controlLockState(path: string): Promise<ControlLock> {
  const text = await unlessMissing(readFile(path, "utf8"))
  if (text === undefined) {
    return { state: "vanished" }
  }
  const owner = parseLockOwner(text)
  if (!("pid" in owner)) {
    return { state: "ownerless" }
  }
  // The text parsed as JSON above, so it parses again.
  const lock = parseJsonText(text)
  const label = plainLockLabel(lock)
  if (pidIsLive(owner.pid)) {
    return { state: "live", label }
  }
  return { state: "dead", label }
}

/**
 * The guard of the lock at `lock`: beside the lock's per-repository directory, named for that
 * directory and the lock. It is not inside that directory, which is removed whenever it is empty:
 * a guard placed there would find it gone, and a registration takes the guard before it makes it.
 */
function controlGuardPath(lock: string): string {
  const directory = dirname(lock)
  return join(dirname(directory), `${basename(directory)}.${basename(lock)}${GUARD_SUFFIX}`)
}

/**
 * Run `step` while this process holds the guard of the lock at `lock`. The lock's registration
 * holds it from before the lock is created until it is filled, and so does every judgement that
 * may remove the lock or call it unverifiable, so none of them sees a lock half written.
 * @throws {LockHeldError} When the guard stays held by another process, naming it and what frees it.
 */
function underControlGuard<T>(lock: string, step: () => Promise<T>): Promise<T> {
  return underLockGuard(
    controlGuardPath(lock),
    `another process is at work on the lock ${lock}`,
    step,
  )
}

/** How each mode is said to possibly run when its lock cannot be judged. */
const MAY_BE_RUNNING = {
  auto: "auto mode may be running",
  watch: "a watch may be running",
} as const

/**
 * What every surface says of a registered mode whose lock could not be judged, for the cause
 * `lockError`, in place of calling it a running mode: that one may be running, and the cause, which
 * says what frees the lock. Undefined for a mode whose lock was judged, which runs.
 */
function unverifiedModeText(
  kind: keyof typeof MAY_BE_RUNNING,
  lockError: string | undefined,
): string | undefined {
  if (lockError === undefined) {
    return undefined
  }
  return `${MAY_BE_RUNNING[kind]} for this repository, and its lock cannot be verified: ${lockError}`
}

/**
 * Why a lock could not be judged, for a person: a guard that stayed held keeps its refusal's own
 * text, which names the guard and what frees it; any other failure is put in plain words.
 */
function lockFailureCause(error: unknown): string {
  if (error instanceof LockHeldError) {
    return error.message
  }
  return plainFailureCause(error)
}

export type { ControlLock }
export { controlLockState, lockFailureCause, underControlGuard, unverifiedModeText }
