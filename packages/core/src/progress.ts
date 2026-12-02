import { mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { slugDir } from "./checkpoint.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE, writeFileAtomic } from "./fsPath.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { isFiniteNumber, isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"

/** Host-owned activity stages, in run order; the single source for the type and its validator. */
const ACTIVITY_STAGES = ["preflight", "gates", "review", "fix", "landing", "delivering"] as const

/** Host-owned activity shown in the TUI footer while a run is doing long work. */
interface FactoryActivity {
  stage: (typeof ACTIVITY_STAGES)[number]
  label: string
  completed: number
  /** Zero means the total is not known yet and the ETA is unbounded. */
  total: number
  startedAt: number
  updatedAt: number
  /** Last time a unit of work actually completed; drives the ETA. */
  lastProgressAt: number
}

const ACTIVITY_FILE = "activity.json"
const MILLISECONDS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60
const CLOCK_FIELD_WIDTH = 2
const MAX_REASONABLE_ETA_HOURS = 6
const MAX_REASONABLE_ETA_MS =
  MAX_REASONABLE_ETA_HOURS * MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND
const STALL_FACTOR = 2
/** Minimum idle grace before an ETA is treated as stalled, however fast units have completed. */
const MIN_STALL_MINUTES = 5
const MIN_STALL_MS = MIN_STALL_MINUTES * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND
const STAGES: ReadonlySet<string> = new Set(ACTIVITY_STAGES)

/** Repository-local, gitignored activity snapshot for the current run. */
function factoryActivityPath(root: string, slug: string): string {
  return join(slugDir(root, slug), ACTIVITY_FILE)
}

/** Replace the activity snapshot atomically so the TUI never reads half a write. */
async function writeFactoryActivity(
  root: string,
  slug: string,
  activity: FactoryActivity,
): Promise<void> {
  const path = factoryActivityPath(root, slug)
  await mkdir(slugDir(root, slug), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await writeFileAtomic(path, JSON.stringify(activity), { mode: PRIVATE_FILE_MODE })
}

/** Remove stale activity when a run ends or a new invocation starts. */
async function clearFactoryActivity(root: string, slug: string): Promise<void> {
  await rm(factoryActivityPath(root, slug), { force: true })
}

/** Read a valid activity snapshot; malformed or missing state is simply unavailable. */
async function readFactoryActivity(
  root: string,
  slug: string,
): Promise<FactoryActivity | undefined> {
  let text: string
  try {
    text = await readFile(factoryActivityPath(root, slug), "utf8")
  } catch {
    return undefined
  }
  const value = parseJsonText(text)
  if (!validActivity(value)) {
    return undefined
  }
  return value
}

function validActivity(record: unknown): record is FactoryActivity {
  if (!isPlainRecord(record)) {
    return false
  }
  return (
    STAGES.has(String(record.stage)) &&
    typeof record.label === "string" &&
    record.label.trim() !== "" &&
    isNonNegativeSafeInteger(record.completed) &&
    isNonNegativeSafeInteger(record.total) &&
    isFiniteNumber(record.startedAt) &&
    isFiniteNumber(record.updatedAt) &&
    isFiniteNumber(record.lastProgressAt)
  )
}

/**
 * Estimate wall-clock remaining work from completed units and the elapsed
 * observation window. Only finished work reports zero; unknown, overdue or
 * unreasonably long estimates for pending work are unbounded.
 */
function estimateRemainingMs(activity: FactoryActivity, now = Date.now()): number | undefined {
  if (activity.completed >= activity.total && activity.total > 0) {
    return 0
  }
  if (activity.total <= 0 || activity.completed <= 0) {
    return undefined
  }
  const observed = activity.lastProgressAt - activity.startedAt
  if (!Number.isFinite(observed) || observed < 0) {
    return undefined
  }
  const perUnit = observed / activity.completed
  const idle = now - activity.lastProgressAt
  if (idle > Math.max(perUnit * STALL_FACTOR, MIN_STALL_MS)) {
    return undefined
  }
  const remaining = perUnit * (activity.total - activity.completed) - idle
  // Pending work never has zero time left: an overdue estimate is unknown, not done.
  if (!Number.isFinite(remaining) || remaining <= 0) {
    return undefined
  }
  if (remaining <= MAX_REASONABLE_ETA_MS) {
    return remaining
  }
  return undefined
}

/**
 * Compact duration for a progress line: whole seconds below a minute, then
 * `Xm Ys` below an hour, then `Xh Ym` at an hour or more.
 */
function formatDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / MILLISECONDS_PER_SECOND))
  if (seconds < SECONDS_PER_MINUTE) {
    return `${seconds}s`
  }
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE)
  if (minutes < MINUTES_PER_HOUR) {
    return `${minutes}m ${seconds % SECONDS_PER_MINUTE}s`
  }
  const hours = Math.floor(minutes / MINUTES_PER_HOUR)
  return `${hours}h ${minutes % MINUTES_PER_HOUR}m`
}

/** A running clock's label, zero-padded so it keeps its width: `4s`, `3m 12s`, `1h 05m`. */
function formatClock(durationMs: number): string {
  const seconds = Math.max(0, Math.floor(durationMs / MILLISECONDS_PER_SECOND))
  if (seconds < SECONDS_PER_MINUTE) {
    return `${seconds}s`
  }
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE)
  if (minutes < MINUTES_PER_HOUR) {
    return `${minutes}m ${clockField(seconds % SECONDS_PER_MINUTE)}s`
  }
  return `${Math.floor(minutes / MINUTES_PER_HOUR)}h ${clockField(minutes % MINUTES_PER_HOUR)}m`
}

function clockField(value: number): string {
  return String(value).padStart(CLOCK_FIELD_WIDTH, "0")
}

/**
 * Human ETA label: `remaining ∞` when the total is unknown or the estimate is
 * unavailable or unreasonably large, and `estimating remaining` while a known
 * total has no completed unit yet to extrapolate from.
 */
function formatRemaining(activity: FactoryActivity, now = Date.now()): string {
  if (activity.total <= 0) {
    return "remaining ∞"
  }
  if (activity.completed <= 0) {
    return "estimating remaining"
  }
  const remaining = estimateRemainingMs(activity, now)
  if (remaining === undefined) {
    return "remaining ∞"
  }
  return `~${formatDuration(remaining)} remaining`
}

/** `position/total ` for a step or activity with a known total, otherwise nothing. */
function positionPrefix(position: number, total: number): string {
  if (total <= 0) {
    return ""
  }
  return `${position}/${total} `
}

function activityProgress(activity: FactoryActivity, now: number): string {
  const position = positionPrefix(activity.completed, activity.total)
  return `${activity.stage} ${position}· ${activity.label} · ${formatDuration(now - activity.startedAt)} · ${formatRemaining(activity, now)}`
}

/** One step a sweep reported: its label, position and wall-clock span. */
interface SweepStep {
  label: string
  position: number
  total: number
  startedAt: number
  endedAt?: number
}

/** The run status title: the plan, the current host stage and its progress. */
function runStatusTitle(slug: string, activity: FactoryActivity | undefined, now: number): string {
  if (!activity) {
    return `Makina run ${slug} · working`
  }
  return `Makina run ${slug} · ${activityProgress(activity, now)}`
}

/** A sweep's title: its stage, step position, current step, elapsed time and ETA. */
function sweepTitle(slug: string, activity: FactoryActivity, now: number): string {
  return `Makina ${slug} · ${activityProgress(activity, now)}`
}

/** The step log posted into a finished sweep's transcript. */
function sweepLog(
  slug: string,
  sweep: { stage: FactoryActivity["stage"]; steps: SweepStep[] },
  now: number,
): string {
  const lines = sweep.steps.map(
    (step) =>
      `- ${positionPrefix(step.position, step.total)}${step.label} · ${formatDuration((step.endedAt ?? now) - step.startedAt)}`,
  )
  return `Makina ${slug} · ${sweep.stage} finished; steps in order, each with its wall-clock time (the run's next milestone in the invoking chat names its outcome):\n${lines.join("\n")}`
}

export type { FactoryActivity, SweepStep }
export {
  clearFactoryActivity,
  estimateRemainingMs,
  factoryActivityPath,
  formatClock,
  formatDuration,
  formatRemaining,
  readFactoryActivity,
  runStatusTitle,
  sweepLog,
  sweepTitle,
  writeFactoryActivity,
}
