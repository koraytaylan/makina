import { rm } from "node:fs/promises"
import { join } from "node:path"
import {
  admissionLockPath,
  repairLockPath,
  runLockPath,
  selfRepairLockPath,
  slugDir,
  stopRequestPath,
} from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { parseJsonTextOrError } from "./jsonSpans.ts"
import { pidIsLive, underGuard } from "./lockGuard.ts"
import {
  acquireOwnedLock,
  type LockLivenessRules,
  liveLockOwner,
  lockIsLive,
  type ParsedLockOwner,
  type RunLocks,
  refuseLiveLock,
} from "./lockOwner.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import { forEachSequentially } from "./sequential.ts"

const LOCK_STALE_MINUTES = 30

const MILLISECONDS_PER_MINUTE = 60_000

const LOCK_STALE_MS = LOCK_STALE_MINUTES * MILLISECONDS_PER_MINUTE

/**
 * Signals an active lock owner or competing lock acquisition; callers must not start a run.
 * `guard` names the guard directory that stayed held, when that and no lock's owner is the cause;
 * `owner` is the pid of the live process the lock names, when it names one.
 */
class LockHeldError extends Error {
  readonly guard?: string
  readonly owner?: number

  constructor(message: string, options: ErrorOptions & { guard?: string; owner?: number } = {}) {
    super(message, options)
    this.guard = options.guard
    this.owner = options.owner
  }
}

/** Why a lock that holds no owner cannot be verified, and what frees it. */
function ownerlessLockCause(lock: string): string {
  return `the lock ${lock} holds no owner; remove it if no makina process is at work on it`
}

/** The single plan-level guard directory serializing run, admission and repair lock operations. */
function planGuardPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "lock.guard")
}

/** Remove a previous stop marker before resuming; a missing marker is harmless. */
async function clearStopRequest(root: string, slug: string): Promise<void> {
  await rm(stopRequestPath(root, slug), { force: true })
}

/**
 * Acquire a token-owned run lock, refusing live owners or competing acquisitions.
 * A delivery settlement sets `clearsLeftoverStop` to clear a marker with no live target.
 * A start handles leftover stops at admission and keeps stops received since. A recovery
 * or continuation proof keeps any marker it finds so a person's stop or an exhausted
 * automatic repair's stop keeps a later load from adopting the run.
 * The returned asynchronous release is idempotent and never removes another owner's lock.
 * @throws {LockHeldError} When a run or lock acquisition already appears active.
 */
async function acquireLock(
  root: string,
  slug: string,
  options: { clearsLeftoverStop?: boolean; runLocks?: RunLocks } = {},
): Promise<() => Promise<void>> {
  return await acquireOwnedLock(runLockPath(root, slug), {
    runLocks: options.runLocks,
    ...lockPolicy(root, slug, {
      busy: `lock acquisition is active for '${slug}'`,
      message: `a makina run appears active for plan '${slug}'`,
      isLive: () => runLockIsLive(root, slug),
      requireOwner: false,
    }),
    afterChecks: async () => {
      if (options.clearsLeftoverStop && !(await markerHasLiveTarget(root, slug))) {
        await clearStopRequest(root, slug)
      }
    },
  })
}

/**
 * Run `step` while this process holds the guard directory `guard` (see `lockGuard.ts`), so no
 * other acquisition or reaping that takes the same guard interleaves with it. A guard whose
 * process no longer exists is taken over.
 * @throws {LockHeldError} When the guard stays held, naming `busy`, the guard, its holder and how to free it.
 */
function underLockGuard<T>(guard: string, busy: string, step: () => Promise<T>): Promise<T> {
  const refusal = (holder: string): LockHeldError =>
    new LockHeldError(
      `${busy}; ${guard} stayed held by ${holder}; remove it if no makina process is at work on it`,
      { guard },
    )
  return underGuard(guard, { isLive: pidIsLive, refusal }, step)
}

/**
 * A lock file's owner: its valid pid, the JSON parse failure, or content that parses
 * but names no positive safe-integer pid. Callers keep the parse/ownerless
 * difference to explain exactly why an owner cannot be determined.
 */
type LockOwner = ParsedLockOwner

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

const LIVENESS_RULES: LockLivenessRules = {
  staleMs: LOCK_STALE_MS,
  parseOwner: parseLockOwner,
  isPidLive: pidIsLive,
  onParseError: (path, cause) =>
    new LockHeldError(
      `refused: cannot parse owner of ${path} (${errorMessage(cause)}); if no run is active, remove it`,
      { cause },
    ),
  onOwnerless: (path) =>
    new LockHeldError(`refused: cannot determine owner of ${path}; if no run is active, remove it`),
}

function lockPolicy(
  root: string,
  slug: string,
  options: {
    busy?: string
    message: string
    isLive: () => Promise<boolean>
    requireOwner?: boolean
  },
) {
  return {
    guard: planGuardPath(root, slug),
    directory: slugDir(root, slug),
    busy: options.busy ?? options.message,
    message: options.message,
    isLive: options.isLive,
    requireOwner: options.requireOwner,
    parseOwner: parseLockOwner,
    isPidLive: pidIsLive,
    underGuard: underLockGuard,
    ownerlessError: (path: string) => new LockHeldError(ownerlessLockCause(path)),
    liveError: (message: string, owner: number | undefined) =>
      new LockHeldError(message, { owner }),
  }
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
  return lockIsLive(runLockPath(root, slug), LIVENESS_RULES)
}

/** A young incomplete lock blocks acquisition but cannot confirm a repair to a person. */
function repairLockIsLive(path: string, options?: { requireOwner: true }): Promise<boolean> {
  if (options?.requireOwner) {
    return lockIsLive(path, { ...LIVENESS_RULES, staleMs: 0 })
  }
  return lockIsLive(path, LIVENESS_RULES)
}

function selfRepairIsLive(
  root: string,
  slug: string,
  options?: { requireOwner: true },
): Promise<boolean> {
  return repairLockIsLive(selfRepairLockPath(root, slug), options)
}

/** Whether a repair a person started holds the plan, judged as {@link runLockIsLive} judges a run lock. */
function repairIsLive(
  root: string,
  slug: string,
  options?: { requireOwner: true },
): Promise<boolean> {
  return repairLockIsLive(repairLockPath(root, slug), options)
}

/** Whether a stop marker may target a live repair, automatic repair or admission rather than be a leftover. */
async function markerHasLiveTarget(root: string, slug: string): Promise<boolean> {
  const live = await Promise.all([
    selfRepairIsLive(root, slug).catch(() => true),
    admissionIsLive(root, slug).catch(() => true),
    repairIsLive(root, slug).catch(() => true),
  ])
  return live.includes(true)
}

/** Whether a start of the plan is being admitted, judged as {@link runLockIsLive} judges a run lock. */
function admissionIsLive(root: string, slug: string): Promise<boolean> {
  return lockIsLive(admissionLockPath(root, slug), LIVENESS_RULES)
}

/**
 * The live work of a plan, with the outer repair and admission locks taking precedence over a
 * run lock they may already hold.
 * @throws {Error} If any lock's liveness cannot be determined.
 */
async function runLockActivity(
  root: string,
  slug: string,
  includeManualRepair = true,
): Promise<"repairing" | "starting" | "running" | undefined> {
  const [repairing, starting, running, manual] = await Promise.all([
    selfRepairIsLive(root, slug),
    admissionIsLive(root, slug),
    runLockIsLive(root, slug),
    includeManualRepair && repairIsLive(root, slug),
  ])
  if (repairing || manual) {
    return "repairing"
  }
  if (starting) {
    return "starting"
  }
  if (running) {
    return "running"
  }
}

/**
 * Whether a run, an admission or an automatic repair holds the plan, including when a lock's
 * liveness cannot be determined; a repair a person started is the work this leaves out.
 */
function runWorkIsLive(root: string, slug: string): Promise<boolean> {
  return runLockActivity(root, slug, false).then(
    (activity) => activity !== undefined,
    () => true,
  )
}

/**
 * Whether a stop can reach the plan: its run work ({@link runWorkIsLive}) or a repair a person
 * started, including when a lock's liveness cannot be determined.
 */
function runIsStoppable(root: string, slug: string): Promise<boolean> {
  return runLockActivity(root, slug).then(
    (activity) => activity !== undefined,
    () => true,
  )
}

/** Whether a live process owns or an unreadable lock blocks the run or admission lock for `slug`. */
async function liveRunOrAdmission(root: string, slug: string): Promise<boolean> {
  const [runOwner, admissionOwner] = await Promise.all([
    liveLockOwner(runLockPath(root, slug), parseLockOwner, pidIsLive).catch(() => true),
    liveLockOwner(admissionLockPath(root, slug), parseLockOwner, pidIsLive).catch(() => true),
  ])
  return runOwner !== undefined || admissionOwner !== undefined
}

/** A manual repair may need a run lock itself, but no admission or automatic repair can take over its plan. */
function refuseManualRepair(root: string, slug: string, policy: ReturnType<typeof lockPolicy>) {
  return refuseLiveLock(repairLockPath(root, slug), repairIsLive(root, slug), {
    ...policy,
    message: `a repair appears active for plan '${slug}'`,
  })
}

async function acquireAdmissionLock(
  root: string,
  slug: string,
  options: {
    allowSelfRepair?: boolean
    runLocks?: RunLocks
    beforeClearStop?: () => Promise<void>
  } = {},
): Promise<() => Promise<void>> {
  const policy = lockPolicy(root, slug, {
    message: `a start of plan '${slug}' is already being admitted`,
    isLive: () => admissionIsLive(root, slug),
  })
  return await acquireOwnedLock(admissionLockPath(root, slug), {
    runLocks: options.runLocks,
    ...policy,
    beforeCheck: async () => {
      await refuseManualRepair(root, slug, policy)
      await refuseLiveLock(runLockPath(root, slug), runLockIsLive(root, slug), {
        ...policy,
        message: `a makina run appears active for plan '${slug}'`,
      })
      if (!options.allowSelfRepair) {
        await refuseLiveLock(selfRepairLockPath(root, slug), selfRepairIsLive(root, slug), {
          ...policy,
          message: `an automatic repair appears active for plan '${slug}'`,
        })
      }
    },
    afterChecks: async () => {
      if (!options.allowSelfRepair) {
        await options.beforeClearStop?.()
        await clearStopRequest(root, slug)
      }
    },
  })
}

async function acquireSelfRepairLock(root: string, slug: string, runLocks?: RunLocks) {
  const policy = lockPolicy(root, slug, {
    message: `an automatic repair appears active for plan '${slug}'`,
    isLive: () => selfRepairIsLive(root, slug),
  })
  return await acquireOwnedLock(selfRepairLockPath(root, slug), {
    runLocks,
    ...policy,
    beforeCheck: async () => {
      await refuseManualRepair(root, slug, policy)
      await refuseLiveLock(admissionLockPath(root, slug), admissionIsLive(root, slug), {
        ...policy,
        message: `a start of plan '${slug}' is already being admitted`,
      })
      const runPath = runLockPath(root, slug)
      if (await runLockIsLive(root, slug)) {
        const owner = await liveLockOwner(runPath, parseLockOwner, pidIsLive)
        // Leave young ownerless run locks for repairHold's settlement refusal rather than yielding without a live owner.
        if (owner !== undefined) {
          throw new LockHeldError(
            `a makina run appears active for plan '${slug}'; if it crashed, remove ${runPath}`,
            { owner },
          )
        }
      }
    },
  })
}

/**
 * Acquire the lock of a repair a person starts over `slug`, refusing a live run, admission,
 * automatic repair or other repair of it. `whileGuarded` runs under the plan guard before the lock
 * exists, so no stop request that this lock lets through can precede what it reads.
 * @throws {LockHeldError} When the plan is held, or its lock cannot be judged.
 */
async function acquireRepairLock(
  root: string,
  slug: string,
  whileGuarded?: () => Promise<void>,
): Promise<() => Promise<void>> {
  const policy = lockPolicy(root, slug, {
    message: `a repair appears active for plan '${slug}'`,
    isLive: () => repairIsLive(root, slug),
  })
  const held: [string, () => Promise<boolean>, string][] = [
    [
      runLockPath(root, slug),
      () => runLockIsLive(root, slug),
      `a makina run appears active for plan '${slug}'`,
    ],
    [
      admissionLockPath(root, slug),
      () => admissionIsLive(root, slug),
      `a start of plan '${slug}' is already being admitted`,
    ],
    [
      selfRepairLockPath(root, slug),
      () => selfRepairIsLive(root, slug),
      `an automatic repair appears active for plan '${slug}'`,
    ],
  ]
  return await acquireOwnedLock(repairLockPath(root, slug), {
    ...policy,
    beforeCheck: async () => {
      await forEachSequentially(held, ([path, isLive, message]) =>
        refuseLiveLock(path, isLive(), { ...policy, message }),
      )
    },
    afterChecks: whileGuarded,
  })
}

export {
  acquireAdmissionLock,
  acquireLock,
  acquireRepairLock,
  acquireSelfRepairLock,
  admissionIsLive,
  clearStopRequest,
  LOCK_STALE_MS,
  LockHeldError,
  liveRunOrAdmission,
  ownerlessLockCause,
  parseLockOwner,
  planGuardPath,
  repairIsLive,
  runIsStoppable,
  runLockActivity,
  runLockIsLive,
  runWorkIsLive,
  selfRepairIsLive,
  underLockGuard,
}
