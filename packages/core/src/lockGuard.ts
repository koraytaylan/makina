/**
 * The guard directory beside a lock, which one acquisition or reaping of that lock holds at a time.
 * A guard is created by an exclusive `mkdir`, which the released version's guard (an empty directory
 * it makes and removes) refuses and is refused by. The holder then writes an owner file named for its
 * pid into it and holds the guard only if that file is the only entry. An owner file is removed only
 * by its own process or once its process no longer exists, and a directory that holds an entry cannot
 * be removed. So while one process holds the guard its file is in it: whoever writes its file after
 * the holder's listing finds the holder's in its own listing and backs off, and whoever wrote before
 * it was seen by the holder, unless it had already backed off or died. A young empty guard is a held
 * one, since it is a guard of the released version or a holder between two of its steps.
 */
import { mkdir, readdir, rmdir, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { setTimeout as delay } from "node:timers/promises"
import { failAfterCleanup } from "./dispose.ts"
import { errorCode } from "./errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, unlessMissing } from "./fsPath.ts"
import { isPositiveSafeInteger } from "./record.ts"
import { forEachSequentially, REPEAT, repeatSequentially } from "./sequential.ts"

/** Suffix of the guard directory beside a lock. */
const GUARD_SUFFIX = ".guard"

/**
 * How long a guard is waited on before refusal, bounded by wall clock (< {@link GUARD_TRANSITION_MS}
 * so an ownerless directory placed during a step is never treated as stale), with at least two attempts.
 */
const GUARD_WAIT_LIMIT_MS = 2000

const GUARD_WAIT_MS = 2
const GUARD_MAX_WAIT_MS = 15
const GUARD_BACKOFF_FACTOR = 2

const GUARD_MIN_ATTEMPTS = 2

/**
 * How long a guard without an owner file is left alone: its process is releasing or placing it,
 * which takes far less.
 */
const GUARD_TRANSITION_MS = 5000

/** An owner file's name: its process's pid, then a random id. */
const OWNER_NAME = /^(?<pid>[1-9]\d*)\.[0-9a-f-]+$/u

/** The holder of a guard whose owner file is missing or names no process. */
const UNTOLD_HOLDER = "a process that cannot be told"

/** The codes a write into a directory that was removed meanwhile fails with. */
const VANISHED_DIRECTORY_CODES: ReadonlySet<string> = new Set(["ENOENT", "EINVAL"])

/** The codes a removal of a directory that holds an entry fails with. */
const OCCUPIED_DIRECTORY_CODES: ReadonlySet<string> = new Set(["ENOTEMPTY", "EEXIST"])

/** What the user of a guard decides for it. */
interface GuardRules {
  /** Whether the process `pid` still exists; what it throws is thrown, and the guard is not taken. */
  isLive: (pid: number) => boolean
  /** The refusal of a guard that stayed held, given its holder in words. */
  refusal: (holder: string) => Error
  /** Optional wall-clock limit before refusing a held guard; defaults to {@link GUARD_WAIT_LIMIT_MS}. */
  readonly waitLimitMs?: number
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

/**
 * Run `step` while this process holds the guard directory `guard`; the guard is released whatever
 * `step` does. A guard whose process no longer exists is taken over, and one another process holds
 * is tried {@link GUARD_ATTEMPTS} times.
 * @throws {Error} `rules.refusal` when the guard stays held.
 */
async function underGuard<T>(guard: string, rules: GuardRules, step: () => Promise<T>): Promise<T> {
  const release = await holdGuard(guard, rules)
  let outcome: T
  try {
    outcome = await step()
  } catch (error) {
    return failAfterCleanup(error, [release], "lock guard")
  }
  await release()
  return outcome
}

/** Place this process's guard at `guard` and answer its release. */
function holdGuard(guard: string, rules: GuardRules): Promise<() => Promise<void>> {
  const owner = `${process.pid}.${crypto.randomUUID()}`
  const startedAt = Date.now()
  const waitLimitMs = rules.waitLimitMs ?? GUARD_WAIT_LIMIT_MS
  let waitMs = GUARD_WAIT_MS
  return repeatSequentially(async (attempt) => {
    const holder = await guardHolder(guard, rules)
    if (holder === undefined && (await placeGuard(guard, owner))) {
      return () => releaseGuard(guard, owner)
    }
    if (attempt + 1 >= GUARD_MIN_ATTEMPTS && Date.now() - startedAt >= waitLimitMs) {
      const latestHolder = (await guardHolder(guard, rules)) ?? holder ?? UNTOLD_HOLDER
      throw rules.refusal(latestHolder)
    }
    await delay(waitMs + Math.random() * waitMs)
    waitMs = Math.min(waitMs * GUARD_BACKOFF_FACTOR, GUARD_MAX_WAIT_MS)
    return REPEAT
  })
}

/**
 * Who holds `guard`, in the words of a refusal, or undefined when a guard can be created there: it
 * is absent, or it was empty for {@link GUARD_TRANSITION_MS} or every owner file in it named a
 * process that no longer exists, and it was removed here.
 */
async function guardHolder(guard: string, rules: GuardRules): Promise<string | undefined> {
  const names = await unlessMissing(readdir(guard))
  if (names === undefined) {
    return undefined
  }
  if (names.length === 0) {
    if (await olderThanTransition(guard)) {
      await removeGuardDirectory(guard)
      return undefined
    }
    return UNTOLD_HOLDER
  }
  const holders = names.map((name) => ownerHolder(name, rules))
  const gone = names.filter((_, index) => holders[index] === undefined)
  await forEachSequentially(gone, (name) => unlessMissing(unlink(join(guard, name))))
  const holder = holders.find((found) => found !== undefined)
  if (holder === undefined) {
    await removeGuardDirectory(guard)
  }
  return holder
}

/** The live process an owner file's name tells of, in words, or undefined when that process no longer exists. */
function ownerHolder(name: string, rules: GuardRules): string | undefined {
  const pid = Number(OWNER_NAME.exec(name)?.groups?.pid)
  if (!isPositiveSafeInteger(pid)) {
    return UNTOLD_HOLDER
  }
  if (rules.isLive(pid)) {
    return `process ${pid}`
  }
  return undefined
}

/** Whether `path` was last changed {@link GUARD_TRANSITION_MS} ago or earlier; a path that is gone was not. */
async function olderThanTransition(path: string): Promise<boolean> {
  const info = await unlessMissing(stat(path))
  return info !== undefined && Date.now() - info.mtimeMs >= GUARD_TRANSITION_MS
}

/**
 * Create `guard` and this process's owner file `owner` in it, and answer whether this process now
 * holds it: its file is the only entry. Answers false when the guard exists, or when another
 * process's file is there too, in which case this process's file and the guard are removed again.
 */
async function placeGuard(guard: string, owner: string): Promise<boolean> {
  try {
    await mkdir(guard, { mode: PRIVATE_DIRECTORY_MODE })
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      return false
    }
    throw error
  }
  let names: string[]
  try {
    await writeFile(join(guard, owner), "", { flag: "wx", mode: PRIVATE_FILE_MODE })
    names = await readdir(guard)
  } catch (error) {
    // A contender removed the guard while it was still empty; macOS answers `EINVAL` where Linux answers `ENOENT`.
    if (VANISHED_DIRECTORY_CODES.has(errorCode(error))) {
      return false
    }
    return failAfterCleanup(error, [() => releaseGuard(guard, owner)], "lock guard")
  }
  if (names.length === 1 && names[0] === owner) {
    return true
  }
  await releaseGuard(guard, owner)
  return false
}

/** Remove the owner file `owner` from `guard`, which frees it, then the directory unless another holder's is there. */
async function releaseGuard(guard: string, owner: string): Promise<void> {
  await unlessMissing(unlink(join(guard, owner)))
  await removeGuardDirectory(guard)
}

/** Remove the directory `guard` unless it is gone or holds an entry. */
async function removeGuardDirectory(guard: string): Promise<void> {
  await unlessMissing(
    rmdir(guard).catch((error: unknown) => {
      if (!OCCUPIED_DIRECTORY_CODES.has(errorCode(error))) {
        throw error
      }
    }),
  )
}

export type { GuardRules }
export { GUARD_SUFFIX, GUARD_TRANSITION_MS, pidIsLive, underGuard }
