/** The startup auto-resume pass: adopting marked and failed runs, and waiting for a predecessor's run lock. */

import {
  backgroundRunActive,
  backgroundRunKey,
  clearAutoResumeMarker,
  readAutoResumeMarker,
  SELF_REPAIR_REASON,
  writeAutoResumeMarker,
} from "./backgroundRun.ts"
import { factoryStateSlugs, loadCheckpoint } from "./checkpoint.ts"
import { admissionIsLive, LockHeldError, runIsStoppable, runLockIsLive } from "./checkpointLock.ts"
import { stopRequested } from "./checkpointStop.ts"
import { checkoutRoot } from "./dashboard.ts"
import { errorMessage, isRefusal } from "./errorMessage.ts"
import { pathPresent } from "./fsPath.ts"
import { owningCheckoutRoot, tryRepositoryRoot } from "./gitRepository.ts"
import { publishHostNotice } from "./hostNotice.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { ignoreRejection } from "./noop.ts"
import type {
  AutoResumeScope,
  LoadedResume,
  LockWaitBudget,
  Log,
  ResumeInput,
  ResumeOutcome,
} from "./pluginContract.ts"
import { abortableDelay } from "./pluginLifetime.ts"
import { hostsResume } from "./pluginResumeInput.ts"
import {
  type DeferredResume,
  noticeResumeHeld,
  noticeResumeNotStarted,
  retainedResumeAdvice,
} from "./pluginResumeNotices.ts"
import { type ShownResume, shownRoot, showResume } from "./pluginResumeShown.ts"
import { declineStoppedResume, resumeReleasedRun } from "./pluginResumeStart.ts"
import {
  isRetainableRefusal,
  resumeFailureCause,
  retainRefusedMarker,
} from "./pluginResumeState.ts"
import { forEachSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { runEnding } from "./supervisedRuns.ts"

/** Lock polls while an unloaded predecessor drains; about 100 s in total with the backoff below. */
const AUTO_RESUME_LOCK_RETRIES = 24
/** First lock retry delay; each later retry doubles it up to the cap. */
const AUTO_RESUME_LOCK_RETRY_MS = 250
/** Upper bound for one lock retry delay. */
const AUTO_RESUME_LOCK_RETRY_MAX_MS = 5000

const DEFAULT_LOCK_WAIT: LockWaitBudget = {
  retries: AUTO_RESUME_LOCK_RETRIES,
  baseDelayMs: AUTO_RESUME_LOCK_RETRY_MS,
  maxDelayMs: AUTO_RESUME_LOCK_RETRY_MAX_MS,
}

/** One in-process guard shared by every reloaded plugin instance. */
function autoResumeGuard(): Set<string> {
  return reloadSafeRegistry("auto-resumes", () => new Set<string>())
}

/**
 * Show that the interrupted-run scan is starting: in the instance's conversation when it has one,
 * otherwise as a host notice. A deleted location has no repository, so it has no run to describe.
 */
async function announceAutoResumeScan(scope: AutoResumeScope): Promise<void> {
  const { directory, currentSessionId, api } = scope
  const text = "Checking for interrupted runs to resume."
  if (currentSessionId !== undefined) {
    await roleMilestone(api, currentSessionId, text, { stage: "resume" })
  } else if (directory && (await pathPresent(directory))) {
    await publishHostNotice(await checkoutRoot(directory), text)
  }
}

/**
 * Resume runs that a previous plugin instance aborted for a host unload, and
 * adopt failed runs nothing repairs for automatic repair. The
 * checkpoint already owns the plan, base and accepted work; only admission and
 * the final report need to be re-established in this plugin instance. Runs,
 * markers and background keys live under the checkout root, so a host opened
 * in a subdirectory scans the same root that implementation commands use.
 */
async function autoResumeInterruptedRuns(scope: AutoResumeScope): Promise<void> {
  const { directory } = scope
  if (!directory) {
    return
  }
  await announceAutoResumeScan(scope)
  const shown = await showResumes(scope, directory)
  try {
    await resumePass(scope, directory, shown)
  } finally {
    await Promise.all([...shown.values()].map((resume) => resume.settle()))
  }
}

/** Put every run this pass may resume on the view, before the first wait of the pass. */
async function showResumes(
  scope: AutoResumeScope,
  directory: string,
): Promise<Map<string, ShownResume>> {
  const shown = new Map<string, ShownResume>()
  const root = await shownRoot(directory)
  if (root === undefined) {
    return shown
  }
  const slugs = await factoryStateSlugs(root).catch(() => [])
  await forEachSequentially(slugs, async (slug) => {
    try {
      // A resume another instance of this process already has under way shows itself.
      if (autoResumeGuard().has(backgroundRunKey(root, slug))) {
        return
      }
      const marked = readAutoResumeMarker(root, slug) !== undefined
      if (!(marked || (await adoptableFailedRun(root, slug, scope.log)))) {
        return
      }
      const resume = await showResume(root, slug, scope.log)
      if (resume !== undefined) {
        shown.set(slug, resume)
      }
    } catch (error) {
      scope.log(`could not show the resume of ${slug}: ${errorMessage(error)}`)
    }
  })
  return shown
}

/** The pass itself, once the runs it may resume are on the view. */
async function resumePass(
  scope: AutoResumeScope,
  directory: string,
  shown: ReadonlyMap<string, ShownResume>,
): Promise<void> {
  const { log, beforeAdoption, lifetime } = scope
  if (beforeAdoption !== undefined && !(await beforeAdoption(lifetime.signal))) {
    log(`auto-resume was held back for ${directory}, so every resume marker stays`)
    for (const resume of shown.values()) {
      resume.gaveUp(
        "a role session of an earlier run is not confirmed stopped; makina tries again at its next load",
      )
    }
    return
  }
  // A location deleted since the host opened it, such as a finished checkout, holds no run to resume.
  if (!(await pathPresent(directory))) {
    return
  }
  // A folder outside Git cannot own a factory run.
  // A factory worktree location resolves to the checkout that owns its factory state.
  const root = await owningCheckoutRoot(directory).catch(async (error: unknown) => {
    // Git's own failure outside a work tree is the expected skip, so it logs only when Git sees a work tree.
    if (isRefusal(errorMessage(error))) {
      return
    }
    if ((await tryRepositoryRoot(directory)) !== undefined) {
      log(`auto-resume skipped for ${directory}: ${errorMessage(error)}`)
    }
  })
  if (!root) {
    return
  }
  const slugs = await factoryStateSlugs(root).catch((error: unknown) => {
    log(`auto-resume could not list saved runs under ${root}: ${errorMessage(error)}`)
    return []
  })
  await Promise.allSettled(
    slugs.map(async (slug) => {
      try {
        // A run an unload interrupted has a marker; an idle failed run is adopted
        // for automatic repair; every other saved run is not ours to judge.
        const marked = readAutoResumeMarker(root, slug) !== undefined
        if (!(marked || (await adoptFailedRun(root, slug, log)))) {
          return
        }
        const key = backgroundRunKey(root, slug)
        const guard = autoResumeGuard()
        if (guard.has(key)) {
          return
        }
        guard.add(key)
        try {
          await resumeShownRun({ ...scope, directory, root, slug }, shown.get(slug))
        } finally {
          guard.delete(key)
        }
      } catch (error) {
        // allSettled would otherwise drop this slug's failure without a trace.
        log(`makina auto-resume for ${slug} failed: ${errorMessage(error)}`)
        shown.get(slug)?.gaveUp(errorMessage(error))
      }
    }),
  )
}

/**
 * Resume one marked run that is on the view as `shown`: a person's stop of it ends every wait, and
 * the cause makina gives up on it with stays there.
 */
async function resumeShownRun(input: ResumeInput, shown: ShownResume | undefined): Promise<void> {
  const { lifetime, beforeResume } = input
  const stopped = shown?.stopped
  let waits = lifetime.signal
  if (stopped !== undefined) {
    waits = AbortSignal.any([lifetime.signal, stopped])
  }
  try {
    await beforeResume?.(waits)
  } catch (error) {
    // A wait the person's stop cut short is answered below, by the stop itself.
    if (!stopped?.aborted) {
      throw error
    }
  }
  await resumeInterruptedRun({ ...input, stopped, gaveUp: shown?.gaveUp, waiting: shown?.waiting })
}

/**
 * Mark a failed run that nothing repairs for automatic repair, as if an unload
 * had interrupted its repair: a run that failed while no makina instance
 * supervised it (a host that closed, or a makina without automatic repair)
 * must not stay failed. A stop requested during an earlier repair, a live run
 * or repair, a fatal host fault or an unreadable or ownerless checkpoint leaves it alone.
 */
async function adoptFailedRun(root: string, slug: string, log: Log): Promise<boolean> {
  if (!(await adoptableFailedRun(root, slug, log))) {
    return false
  }
  return writeAutoResumeMarker(root, slug, {
    at: Date.now(),
    attempts: 0,
    reason: SELF_REPAIR_REASON,
  })
}

/** Whether the saved run of `slug` is a failed one that automatic repair takes over. */
async function adoptableFailedRun(root: string, slug: string, log: Log): Promise<boolean> {
  try {
    const checkpoint = await loadCheckpoint(root, slug)
    if (
      checkpoint?.phase !== "failed" ||
      checkpoint.fatalHostFault ||
      !checkpoint.invokingSessionID
    ) {
      return false
    }
    return !((await stopRequested(root, slug)) || (await runIsStoppable(root, slug)))
  } catch (error) {
    log(`makina could not judge the saved run ${slug} for automatic repair: ${errorMessage(error)}`)
    return false
  }
}

/**
 * Resume one marked run. The checkpoint is judged only after the predecessor's
 * run lock is released: an unloaded predecessor saves its stopped checkpoint
 * (with the unload reason) while unwinding under that lock, so reading it any
 * earlier would see a still-running checkpoint and wrongly drop the marker.
 */
async function resumeInterruptedRun(input: ResumeInput): Promise<void> {
  const { log, root, slug } = input
  const loaded: LoadedResume = {}
  if (!(await hostsResume(input))) {
    return
  }
  try {
    const result = await startWhenLockReleases(input, loaded)
    if ("message" in result) {
      await noticeResumeHeld(input, result)
      return
    }
    if (result.kind === "started") {
      log(`makina auto-resumed ${slug} after a host plugin reload`)
    } else {
      log(`makina auto-resume for ${slug} ended without starting: ${result.kind}`)
    }
  } catch (error) {
    // An unload mid-admission keeps the marker so the next plugin instance retries the run.
    if (input.lifetime.signal.aborted) {
      log(`makina auto-resume for ${slug} abandoned during unload: ${errorMessage(error)}`)
      return
    }
    // A refusal keeps the marker for a later load; every other failure is not retryable.
    const retained = isRetainableRefusal(error)
    if (retained) {
      retainRefusedMarker(root, slug)
    } else {
      clearAutoResumeMarker(root, slug)
    }
    const cause = resumeFailureCause(errorMessage(error))
    const { checkpoint } = loaded
    if (!checkpoint) {
      log(`makina auto-resume for ${slug} ${cause}`)
      input.gaveUp?.(cause)
      return
    }
    let advice: string | undefined
    if (retained) {
      const attempts = readAutoResumeMarker(root, slug)?.attempts
      advice = retainedResumeAdvice(input.toolCalling, checkpoint.planDir, attempts)
    }
    await noticeResumeNotStarted({ ...input, checkpoint }, cause, advice)
  }
}

type LockWaitResult = { kind: ResumeOutcome } | DeferredResume

/**
 * Start the resumed run once the unloaded predecessor releases its run lock.
 * The wait polls the run lock with runLockIsLive and bounded backoff before
 * calling admission, so a held lock does not repeat admission or plan and
 * config loading per attempt and the marker is kept. If the lock is contested
 * between that liveness probe and startFactory's acquireLock, the resulting
 * LockHeldError is thrown before any preflight runs and spends the same retry
 * budget. A lock that cannot be read is waited for in the same way and then
 * answered as unreadable, not held, since nothing is known to hold it and
 * nothing releases it. It abandons without starting when the plugin unloads
 * or another run claimed the marker; an unloaded predecessor still draining in
 * this process is awaited within that budget. Lock retries never spend the
 * host-reload attempt budget.
 */
async function announceLockWait(input: ResumeInput, loaded: LoadedResume): Promise<void> {
  const { root, slug } = input
  input.waiting?.("Waiting for the run lock of an earlier host to release, then resuming.")
  const checkpoint = loaded.checkpoint ?? (await loadCheckpoint(root, slug).catch(() => undefined))
  const sessionId = checkpoint?.invokingSessionID
  if (sessionId !== undefined) {
    ignoreRejection(
      roleMilestone(
        input.api,
        sessionId,
        `Auto-resume of ${slug} is waiting for the run lock to release.`,
        { stage: "wait" },
      ),
    )
  }
}

async function startWhenLockReleases(
  input: ResumeInput,
  loaded: LoadedResume,
  attempt = 0,
): Promise<LockWaitResult> {
  const { root, slug } = input
  const { signal } = input.lifetime
  if (attempt > 0) {
    if (attempt === 1) {
      await announceLockWait(input, loaded)
    }
    await waitForRetry(input, attempt)
  }
  if (input.stopped?.aborted && !signal.aborted) {
    return { kind: await declineStoppedResume(input, loaded) }
  }
  if (signal.aborted || !readAutoResumeMarker(root, slug)) {
    return { kind: "abandoned" }
  }
  // The unloaded predecessor still drains in this process: wait for its outcome within the same
  // bounded budget as a held lock, then judge the marker; abandoning here would never resume.
  if (stillDraining(root, slug)) {
    if (attempt >= input.lockWait.retries) {
      return { kind: "held", message: `the unloaded run for plan '${slug}' is still draining` }
    }
    return startWhenLockReleases(input, loaded, attempt + 1)
  }
  let deferred: DeferredResume = {
    kind: "held",
    message: `a makina run appears active for plan '${slug}'`,
  }
  try {
    // Wait on run and admission locks: an unreadable or ownerless lock may still be held by an
    // unloading predecessor, so retry while keeping the marker (self-repair locks are handled by
    // holdBackRepair and resumeFailedRepair directly so exhausted repair notices never stall).
    const liveCheck = (probe: Promise<boolean>): Promise<boolean> =>
      probe.catch((error: unknown) => {
        if (error instanceof LockHeldError) {
          throw error
        }
        deferred = { kind: "unreadable", message: errorMessage(error) }
        return true
      })
    const live = (
      await Promise.all([
        liveCheck(runLockIsLive(root, slug)),
        liveCheck(admissionIsLive(root, slug)),
      ])
    ).includes(true)
    if (!live) {
      return { kind: await resumeReleasedRun(input, loaded) }
    }
  } catch (error) {
    if (!(error instanceof LockHeldError)) {
      throw error
    }
    deferred = { kind: "held", message: errorMessage(error) }
  }
  if (attempt >= input.lockWait.retries) {
    return deferred
  }
  return startWhenLockReleases(input, loaded, attempt + 1)
}

/** Whether the run an unload aborted in this process has not settled yet. */
function stillDraining(root: string, slug: string): boolean {
  const key = backgroundRunKey(root, slug)
  return backgroundRunActive(key) || runEnding(key) !== undefined
}

/** Wait out one lock retry; a person's stop of the resume ends the wait early. */
async function waitForRetry(input: ResumeInput, attempt: number): Promise<void> {
  const { lifetime, stopped } = input
  let waits = lifetime.signal
  if (stopped !== undefined) {
    waits = AbortSignal.any([lifetime.signal, stopped])
  }
  try {
    await abortableDelay(lockRetryDelay(input.lockWait, attempt), waits)
  } catch (error) {
    if (!stopped?.aborted) {
      throw error
    }
  }
}

/** Exponential backoff for one lock retry, capped so the whole wait stays bounded. */
function lockRetryDelay(budget: LockWaitBudget, attempt: number): number {
  return Math.min(budget.baseDelayMs * 2 ** (attempt - 1), budget.maxDelayMs)
}

export { autoResumeInterruptedRuns, DEFAULT_LOCK_WAIT }
