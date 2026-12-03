/**
 * Whether the lock of one piece of background work (see `backgroundControl.ts`) names a process
 * that still runs, and the label it records for the person.
 */
import { readFile } from "node:fs/promises"
import { parseLockOwner, pidIsLive } from "./checkpointLock.ts"
import { errorMessage } from "./errorMessage.ts"
import { unlessMissing } from "./fsPath.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { isPlainRecord } from "./record.ts"

/** Lock owner state: running, absent from disk, or a process that no longer exists. */
type LockState = "live" | "vanished" | "dead"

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
 * Whether the lock at `path` names a running process, has vanished, or names a process that no
 * longer exists, and the label it records.
 * @throws {Error} When the lock's owner cannot be parsed or probed.
 */
async function controlLockState(path: string): Promise<ControlLock> {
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

export type { ControlLock }
export { controlLockState }
