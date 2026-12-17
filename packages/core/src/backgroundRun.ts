/**
 * Host-owned registry for implementation runs that outlive the tool call that
 * started them. A run keeps its lock and role sessions until it settles; a host
 * unload aborts the in-process work but leaves a resume marker so the reloaded
 * plugin can continue the same checkpoint instead of losing the run.
 */
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { slugDir } from "./checkpoint.ts"
import { appendDiagnostic } from "./diagnostics.ts"
import { isMissingFileError, PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "./fsPath.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { noop } from "./noop.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { isFiniteNumber, isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"
import { isSelfRepairBudget, type SelfRepairBudget } from "./selfRepair.ts"

interface BackgroundRun {
  /** Repository root whose plan this run executes; locates its resume marker. */
  readonly root: string
  /** Plan slug this run executes; locates its resume marker. */
  readonly slug: string
  /** Auto mode’s earlier attempts, shared until unload to avoid copying the history per plan. */
  readonly auto?: ReadonlySet<string>
  readonly repairBudget?: SelfRepairBudget
  /**
   * Plugin instance that admitted the run. The registry is process-wide and
   * survives module reloads, so two instances never start the same plan twice,
   * but only the owning instance's unload may abort the run or drain its entry.
   */
  owner: object
  controller: AbortController
  outcome: Promise<string>
  /** Set when a host unload aborted this run; its resume marker must survive settlement. */
  reloadAborted?: boolean
  /**
   * Host-reload attempts the unload's resume marker recorded for this run; unset
   * when no unload aborted it or the marker write failed, so its settled report
   * must still offer the manual resume.
   */
  resumeAttempts?: number
  /**
   * Host-reload attempts already spent before this run was admitted. The
   * factory clears the on-disk marker once it holds the lock, so an
   * auto-resumed run carries its count here until the next unload records it.
   */
  priorAttempts: number
  /** When this run was admitted; a run that outlived {@link STABLE_RUN_MS} restarts the reload budget. */
  readonly admittedAt: number
}

/**
 * Abort reason for a host plugin unload. The plugin derives the auto-resumable
 * checkpoint stop cause from it, so every unload abort must use this exact text.
 */
const UNLOAD_REASON = "plugin unloaded"

/** Marker reason for a failed run whose automatic repair a host unload interrupted. */
const SELF_REPAIR_REASON = "automatic repair interrupted by a plugin unload"

/**
 * Run time after which an unload no longer counts toward the previous reloads'
 * budget. The budget stops a location that unloads every resumed run from
 * looping forever; a run that worked this long before an unrelated host reload
 * (an app restart, a plugin update) was not caught in such a loop, so that
 * unload records its first attempt again rather than spending a long run's
 * whole budget across hours of independent reloads.
 */
const STABLE_RUN_MS = 600_000

/**
 * Persisted proof that a host unload interrupted an active run. `auto` records that auto mode
 * started the run, so the instance that resumes it carries auto mode on once it settles.
 */
interface AutoResumeMarker {
  at: number
  attempts: number
  reason: string
  auto?: ReadonlySet<string>
  /** Absent before the first automatic repair and on older markers. */
  repairBudget?: SelfRepairBudget
}

/** An empty set starts auto mode with no prior attempts. Absence denotes a standalone or watch run. */
function autoModeField(auto: ReadonlySet<string> | undefined): { auto?: ReadonlySet<string> } {
  if (auto !== undefined) {
    return { auto }
  }
  return {}
}

/** Process-wide run registry shared by every plugin instance, reloaded modules included. */
interface BackgroundRunRegistry {
  /** Runs still executing, by {@link backgroundRunKey}. */
  readonly active: Map<string, BackgroundRun>
  /** Each plan's last started run, kept after settlement until its owner drains. */
  readonly outcomes: Map<string, BackgroundRun>
}

/**
 * Keep the run registry across module reloads, as the auto-resume guard does,
 * so a reloaded instance sees a predecessor's draining run instead of relying
 * on the run lock alone; owner checks still scope every abort and drain.
 */
function backgroundRunRegistry(): BackgroundRunRegistry {
  return reloadSafeRegistry<BackgroundRunRegistry>("background-runs", () => ({
    active: new Map<string, BackgroundRun>(),
    outcomes: new Map<string, BackgroundRun>(),
  }))
}

const { active, outcomes } = backgroundRunRegistry()

/** Stable key for one repository plan, independent of the invoking session. */
function backgroundRunKey(root: string, slug: string): string {
  return `${root}\u0000${slug}`
}

/** Gitignored marker read by the next plugin instance for the same location. */
function autoResumePath(root: string, slug: string): string {
  return join(slugDir(root, slug), "auto-resume.json")
}

/**
 * Read a marker without treating malformed local state as a reason to resume.
 * An invalid repair budget throws: treating it as absent would let the next
 * load adopt the failed run with a fresh budget. Read failures other than a
 * missing file also throw so an interrupted run is never skipped silently.
 */
function readAutoResumeMarker(root: string, slug: string): AutoResumeMarker | undefined {
  let text: string
  try {
    text = readFileSync(autoResumePath(root, slug), "utf8")
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined
    }
    throw error
  }
  const record = parseJsonText(text)
  if (!isPlainRecord(record)) {
    return undefined
  }
  const { repairBudget } = record
  if (repairBudget !== undefined && !isSelfRepairBudget(repairBudget)) {
    throw new Error(`invalid automatic repair budget for ${slug} in ${autoResumePath(root, slug)}`)
  }
  if (
    isFiniteNumber(record.at) &&
    isNonNegativeSafeInteger(record.attempts) &&
    typeof record.reason === "string"
  ) {
    // Older markers have only the flag. Never discard corrupt history and retry the whole queue.
    const { visited = [] } = record
    if (
      !(
        Array.isArray(visited) &&
        visited.every((entry) => typeof entry === "string" && planDirectoryPattern.test(entry))
      )
    ) {
      return undefined
    }
    return {
      at: record.at,
      attempts: record.attempts,
      reason: record.reason,
      ...(repairBudget && { repairBudget }),
      ...(record.auto === true && { auto: new Set<string>(visited) }),
    }
  }
  return undefined
}

/**
 * Replace a resume marker atomically: the marker is written to a unique
 * temporary file and renamed into place, so a reader never sees a partial
 * marker. Returns false, leaving no temporary file, when the write fails.
 */
function writeAutoResumeMarker(root: string, slug: string, marker: AutoResumeMarker): boolean {
  const path = autoResumePath(root, slug)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    mkdirSync(slugDir(root, slug), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    const { auto, ...fields } = marker
    const record = { ...fields, ...(auto !== undefined && { auto: true, visited: [...auto] }) }
    writeFileSync(temporary, JSON.stringify(record), { mode: PRIVATE_FILE_MODE })
    renameSync(temporary, path)
    return true
  } catch {
    discardTemporary(temporary)
    return false
  }
}

/** Remove a failed marker write's temporary file without letting cleanup throw. */
function discardTemporary(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // Marker writes are best effort; an unload must still abort the in-process run.
  }
}

/** Remove a marker after a resumed run is admitted or a manual run takes ownership. */
function clearAutoResumeMarker(root: string, slug: string): void {
  rmSync(autoResumePath(root, slug), { force: true })
}

/**
 * Track a started run for its owning plugin instance so that instance's unload
 * can abort it and tests can await its outcome. An auto-resumed run passes the
 * attempts its marker already recorded so the reload budget accumulates; a
 * manual start leaves it at zero and therefore resets the budget.
 */
function trackBackgroundRun(
  plan: { root: string; slug: string },
  controller: AbortController,
  outcome: Promise<string>,
  options: Pick<BackgroundRun, "owner" | "auto" | "repairBudget"> & { priorAttempts?: number },
): void {
  const key = backgroundRunKey(plan.root, plan.slug)
  const run: BackgroundRun = {
    root: plan.root,
    slug: plan.slug,
    ...autoModeField(options.auto),
    repairBudget: options.repairBudget,
    owner: options.owner,
    controller,
    outcome,
    priorAttempts: options.priorAttempts ?? 0,
    admittedAt: Date.now(),
  }
  active.set(key, run)
  outcomes.set(key, run)
  const settle = (): void => {
    if (active.get(key) !== run) {
      return
    }
    active.delete(key)
    if (!run.reloadAborted) {
      clearAutoResumeMarker(run.root, run.slug)
    }
  }
  outcome.then(settle, settle).catch(noop)
}

/** Last started outcome for a plan, retained after settlement for deterministic observation. */
function backgroundRunOutcome(key: string): Promise<string> | undefined {
  return outcomes.get(key)?.outcome
}

/**
 * Host-reload attempts recorded in the resume marker a host unload wrote for
 * exactly this `outcome` of the plan `key`; undefined when no unload aborted
 * it, its marker write failed, or the plan's latest run is another one. Read it
 * synchronously when the outcome settles, before its owner drains the entry.
 */
function backgroundRunResumeAttempts(key: string, outcome: Promise<string>): number | undefined {
  const run = outcomes.get(key)
  if (run?.outcome === outcome) {
    return run.resumeAttempts
  }
  return undefined
}

/** Prevent a second setup pass from starting the same plan while its resumed run is active. */
function backgroundRunActive(key: string): boolean {
  return active.has(key)
}

/** Registry entries of one plugin instance's runs, as `[key, run]` pairs. */
function ownedRuns(registry: Map<string, BackgroundRun>, owner: object): [string, BackgroundRun][] {
  return [...registry].filter(([, run]) => run.owner === owner)
}

/**
 * Abort each of one plugin instance's active runs immediately and leave a
 * resume marker for the reloaded plugin; runs other instances own are left
 * untouched. A run already aborted for an unload is skipped, so repeated calls
 * before it settles record one reload attempt rather than inflating the budget.
 */
function abortBackgroundRuns(owner: object): void {
  for (const [key] of ownedRuns(active, owner)) {
    abortBackgroundRun(key)
  }
}

/**
 * Abort one active run for a host unload and leave its resume marker, exactly
 * as {@link abortBackgroundRuns} does for every run; used for a run admitted
 * after the unload began. The marker adds one attempt to the run's prior
 * attempts, or records the first one when the run outlived {@link STABLE_RUN_MS}.
 * Unknown keys and runs already aborted for an unload are ignored, and the marker is written even when the run's controller was
 * already aborted, so its settlement keeps the marker. The reason is always
 * {@link UNLOAD_REASON}, which the next instance's auto-resume recognises.
 */
function abortBackgroundRun(key: string): void {
  const run = active.get(key)
  if (!run || run.reloadAborted) {
    return
  }
  let attempts = run.priorAttempts + 1
  if (Date.now() - run.admittedAt >= STABLE_RUN_MS) {
    attempts = 1
  }
  // A marker failure is best effort; the in-process run must still stop.
  const marker = {
    at: Date.now(),
    attempts,
    reason: UNLOAD_REASON,
    ...autoModeField(run.auto),
    repairBudget: run.repairBudget,
  }
  if (writeAutoResumeMarker(run.root, run.slug, marker)) {
    run.resumeAttempts = attempts
  } else {
    appendDiagnostic(
      `could not record the automatic resume for ${run.slug}; its run stops and will not resume on its own`,
    )
  }
  run.reloadAborted = true
  run.controller.abort(new Error(UNLOAD_REASON))
}

/**
 * Await one plugin instance's runs after interrupting role sessions; locks
 * release in their finally blocks. Only that instance's registry entries are
 * then forgotten, and only while they still map to the drained run, so a newer
 * run another instance admitted for the same plan stays tracked.
 */
async function drainBackgroundRuns(owner: object): Promise<void> {
  // Every active run is also its plan's latest recorded run.
  const drained = ownedRuns(outcomes, owner)
  await Promise.allSettled(drained.map(([, run]) => run.outcome))
  for (const [key, run] of drained) {
    if (active.get(key) === run) {
      active.delete(key)
    }
    if (outcomes.get(key) === run) {
      outcomes.delete(key)
    }
  }
}

export type { AutoResumeMarker }
export {
  abortBackgroundRun,
  abortBackgroundRuns,
  autoModeField,
  backgroundRunActive,
  backgroundRunKey,
  backgroundRunOutcome,
  backgroundRunResumeAttempts,
  clearAutoResumeMarker,
  drainBackgroundRuns,
  readAutoResumeMarker,
  SELF_REPAIR_REASON,
  STABLE_RUN_MS,
  trackBackgroundRun,
  UNLOAD_REASON,
  writeAutoResumeMarker,
}
