/**
 * File-level lock mechanics (`replaceDeadLock`, `ownedLockRelease`, `liveLockOwner`, `lockIsLive`,
 * `refuseLiveLock`, `acquireOwnedLock`) used internally by `checkpointLock.ts`.
 */
import { mkdir, readFile, rm, stat } from "node:fs/promises"
import { dirname } from "node:path"
import process from "node:process"
import { readBoundedStateFile } from "./fsBoundedRead.ts"
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { isPlainRecord } from "./record.ts"

/** Room for the owner pid, acquisition time and token written by this host. */
const MAX_LOCK_OWNER_BYTES = 4096

/** A lock file's parsed owner record; callers define the parse rules and liveness checks. */
type ParsedLockOwner = { pid: number } | { parseError: unknown } | { ownerless: true }

/** Policy callbacks for classifying a lock file's owner and stale failures. */
interface LockLivenessRules {
  readonly staleMs: number
  readonly parseOwner: (text: string) => ParsedLockOwner
  readonly isPidLive: (pid: number) => boolean
  readonly onParseError: (path: string, error: unknown) => Error
  readonly onOwnerless: (path: string) => Error
}

/** Policy callbacks for acquiring and refusing an owned lock under a guard. */
interface OwnedLockPolicy {
  readonly runLocks?: RunLocks
  readonly guard: string
  readonly busy: string
  readonly directory: string
  readonly message: string
  readonly isLive: () => Promise<boolean>
  readonly requireOwner?: boolean
  readonly parseOwner: (text: string) => ParsedLockOwner
  readonly isPidLive: (pid: number) => boolean
  readonly underGuard: <T>(guard: string, busy: string, step: () => Promise<T>) => Promise<T>
  readonly ownerlessError: (path: string) => Error
  readonly liveError: (message: string, owner: number | undefined) => Error
  readonly beforeCheck?: () => Promise<void>
  readonly afterChecks?: () => Promise<void>
}

/** One invocation's latest token per lock, spanning admission, execution and automatic repair. */
class RunLocks {
  private readonly tokens = new Map<string, string>()

  /** A stop between releasing a failed run and acquiring its repair applies to that repair too. */
  pendingStop?: () => Promise<void>

  acquired(path: string, token: string): void {
    this.tokens.set(path, token)
  }

  /** Check while holding the plan guard, since a later start can take the same paths. */
  async ownsLock(directory: string): Promise<boolean> {
    const matches = await Promise.all(
      Array.from(
        this.tokens,
        ([path, token]) => dirname(path) === directory && lockHasToken(path, token),
      ),
    )
    return matches.includes(true)
  }
}

async function lockHasToken(path: string, token: string): Promise<boolean> {
  const owner = parseJsonText((await readBoundedStateFile(path, MAX_LOCK_OWNER_BYTES)) ?? "")
  return isPlainRecord(owner) && owner.token === token && owner.pid === process.pid
}

/** Replace the lock at `path`, judged not live under its guard, with this process's `token`, atomically. */
async function replaceDeadLock(path: string, token: string): Promise<void> {
  await writeFileAtomic(path, `${JSON.stringify({ pid: process.pid, at: Date.now(), token })}\n`, {
    mode: PRIVATE_FILE_MODE,
  })
}

/**
 * The idempotent release of the lock `token` holds at `path`: it removes the lock only while the
 * lock still names `token`, serialized under `lock.guard` when provided; a lock already gone is released.
 * @throws {Error} When the lock exists but cannot be read or removed; the release can be tried again.
 */
function ownedLockRelease(
  path: string,
  token: string,
  lock?: Pick<OwnedLockPolicy, "underGuard" | "guard" | "busy">,
): () => Promise<void> {
  let released = false
  const removeIfOwned = async (): Promise<void> => {
    if (await lockHasToken(path, token)) {
      await rm(path, { force: true })
    }
  }
  return async () => {
    if (released) {
      return
    }
    if (lock === undefined) {
      await removeIfOwned()
    } else {
      await lock.underGuard(lock.guard, lock.busy, removeIfOwned)
    }
    released = true
  }
}

/** The pid the lock at `path` names, when that process exists; undefined when the lock names none or a process gone. */
async function liveLockOwner(
  path: string,
  parseOwner: (text: string) => ParsedLockOwner,
  isPidLive: (pid: number) => boolean,
): Promise<number | undefined> {
  const text = await unlessMissing(readFile(path, "utf8"))
  if (text === undefined) {
    return undefined
  }
  const owner = parseOwner(text)
  if ("pid" in owner && isPidLive(owner.pid)) {
    return owner.pid
  }
  return undefined
}

/** Whether the lock at `path` is live, or throws a stale error when unparseable/ownerless past `rules.staleMs`. */
async function lockIsLive(path: string, rules: LockLivenessRules): Promise<boolean> {
  const info = await unlessMissing(stat(path))
  if (!info) {
    return false
  }
  const text = await unlessMissing(readFile(path, "utf8"))
  // The owner may release the lock between the stat and the read.
  if (text === undefined) {
    return false
  }
  const owner = rules.parseOwner(text)
  if ("pid" in owner) {
    return rules.isPidLive(owner.pid)
  }
  if (rules.staleMs > 0 && Date.now() - info.mtimeMs < rules.staleMs) {
    return true
  }
  if ("parseError" in owner) {
    throw rules.onParseError(path, owner.parseError)
  }
  throw rules.onOwnerless(path)
}

/** Throw `policy` error carrying any live owner when `isLive` proves `path` is active. */
async function refuseLiveLock(
  path: string,
  isLive: Promise<boolean>,
  policy: Pick<
    OwnedLockPolicy,
    "message" | "requireOwner" | "parseOwner" | "isPidLive" | "ownerlessError" | "liveError"
  >,
): Promise<void> {
  if (!(await isLive)) {
    return
  }
  const owner = await liveLockOwner(path, policy.parseOwner, policy.isPidLive)
  if ((policy.requireOwner ?? true) && owner === undefined) {
    throw policy.ownerlessError(path)
  }
  throw policy.liveError(`${policy.message}; if it crashed, remove ${path}`, owner)
}

/** Acquire an owned lock under `policy.guard` after running `policy.beforeCheck` and `policy.afterChecks`. */
async function acquireOwnedLock(
  path: string,
  policy: OwnedLockPolicy,
): Promise<() => Promise<void>> {
  const token = crypto.randomUUID()
  await mkdir(policy.directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await policy.underGuard(policy.guard, policy.busy, async () => {
    await policy.beforeCheck?.()
    await refuseLiveLock(path, policy.isLive(), policy)
    await policy.afterChecks?.()
    await replaceDeadLock(path, token)
    policy.runLocks?.acquired(path, token)
  })
  return ownedLockRelease(path, token, policy)
}

export type { LockLivenessRules, OwnedLockPolicy, ParsedLockOwner }
export {
  acquireOwnedLock,
  liveLockOwner,
  lockIsLive,
  MAX_LOCK_OWNER_BYTES,
  RunLocks,
  refuseLiveLock,
}
