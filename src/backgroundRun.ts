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
import { noop } from "./noop.ts"

interface BackgroundRun {
  controller: AbortController
  outcome: Promise<string>
  /** Set when a host unload aborted this run; its resume marker must survive settlement. */
  reloadAborted?: boolean
  /**
   * Host-reload attempts already spent before this run was admitted. The
   * factory clears the on-disk marker once it holds the lock, so an
   * auto-resumed run carries its count here until the next unload records it.
   */
  priorAttempts: number
}

/** Persisted proof that a host unload interrupted an active run. */
export interface AutoResumeMarker {
  at: number
  attempts: number
  reason: string
}

const active = new Map<string, BackgroundRun>()
const outcomes = new Map<string, Promise<string>>()

/** Stable key for one repository plan, independent of the invoking session. */
export function backgroundRunKey(root: string, slug: string): string {
  return `${root}\u0000${slug}`
}

/** Gitignored marker read by the next plugin instance for the same location. */
function autoResumePath(root: string, slug: string): string {
  return join(slugDir(root, slug), "auto-resume.json")
}

/** Read a marker without treating malformed local state as a reason to resume. */
export function readAutoResumeMarker(root: string, slug: string): AutoResumeMarker | undefined {
  try {
    const value = JSON.parse(readFileSync(autoResumePath(root, slug), "utf8")) as unknown
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
    const record = value as Record<string, unknown>
    if (
      typeof record.at !== "number" ||
      !Number.isFinite(record.at) ||
      typeof record.attempts !== "number" ||
      !Number.isSafeInteger(record.attempts) ||
      record.attempts < 0 ||
      typeof record.reason !== "string"
    )
      return undefined
    return { at: record.at, attempts: record.attempts, reason: record.reason }
  } catch {
    return undefined
  }
}

/**
 * Replace a resume marker atomically: the marker is written to a unique
 * temporary file and renamed into place, so a reader never sees a partial
 * marker. Returns false, leaving no temporary file, when the write fails.
 */
export function writeAutoResumeMarker(
  root: string,
  slug: string,
  marker: AutoResumeMarker,
): boolean {
  const path = autoResumePath(root, slug)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    mkdirSync(slugDir(root, slug), { recursive: true })
    writeFileSync(temporary, JSON.stringify(marker), { mode: 0o600 })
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
export function clearAutoResumeMarker(root: string, slug: string): void {
  rmSync(autoResumePath(root, slug), { force: true })
}

/**
 * Track a started run so plugin unload can abort it and tests can await its
 * outcome. An auto-resumed run passes the attempts its marker already recorded
 * so the reload budget accumulates; a manual start leaves it at zero and
 * therefore resets the budget.
 */
export function trackBackgroundRun(
  key: string,
  controller: AbortController,
  outcome: Promise<string>,
  options: { priorAttempts?: number } = {},
): void {
  const run: BackgroundRun = { controller, outcome, priorAttempts: options.priorAttempts ?? 0 }
  active.set(key, run)
  outcomes.set(key, outcome)
  const settle = (): void => {
    if (active.get(key)?.outcome !== outcome) return
    active.delete(key)
    if (!run.reloadAborted) clearMarkerForKey(key)
  }
  outcome.then(settle, settle).catch(noop)
}

/** Last started outcome for a plan, retained after settlement for deterministic observation. */
export function backgroundRunOutcome(key: string): Promise<string> | undefined {
  return outcomes.get(key)
}

/** Prevent a second setup pass from starting the same plan while its resumed run is active. */
export function backgroundRunActive(key: string): boolean {
  return active.has(key)
}

function clearMarkerForKey(key: string): void {
  const [root, slug] = key.split("\u0000")
  if (root && slug) clearAutoResumeMarker(root, slug)
}

/**
 * Abort each active run's controller immediately and leave a resume marker for
 * the reloaded plugin. A run already aborted for an unload is skipped, so repeated calls
 * before it settles record one reload attempt rather than inflating the budget.
 */
export function abortBackgroundRuns(reason = "plugin unloaded"): void {
  for (const key of active.keys()) abortBackgroundRun(key, reason)
}

/**
 * Abort one active run for a host unload and leave its resume marker, exactly
 * as {@link abortBackgroundRuns} does for every run; used for a run admitted
 * after the unload began. Unknown keys and runs already aborted for an unload
 * are ignored, and the marker is written even when the run's controller was
 * already aborted, so its settlement keeps the marker.
 */
export function abortBackgroundRun(key: string, reason = "plugin unloaded"): void {
  const run = active.get(key)
  const [root, slug] = key.split("\u0000")
  if (!(run && root && slug) || run.reloadAborted) return
  const existing = readAutoResumeMarker(root, slug)
  // A marker failure is best effort; the in-process run must still stop.
  writeAutoResumeMarker(root, slug, {
    at: Date.now(),
    attempts: Math.max(existing?.attempts ?? 0, run.priorAttempts) + 1,
    reason,
  })
  run.reloadAborted = true
  run.controller.abort(new Error(reason))
}

/** Await every active run after interrupting role sessions; locks release in their finally blocks. */
export async function drainBackgroundRuns(): Promise<void> {
  const pending = [...active.values()].map((run) => run.outcome)
  await Promise.allSettled(pending)
  active.clear()
  outcomes.clear()
}
