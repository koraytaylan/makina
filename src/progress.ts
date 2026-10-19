import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** Host-owned activity shown in the TUI footer while a run is doing long work. */
export interface FactoryActivity {
  stage: "preflight" | "gates" | "review" | "fix" | "landing"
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
const MAX_REASONABLE_ETA_HOURS = 6
const MAX_REASONABLE_ETA_MS =
  MAX_REASONABLE_ETA_HOURS * MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND
const STALL_FACTOR = 2
const MAX_STALL_MINUTES = 5
const MAX_STALL_MS = MAX_STALL_MINUTES * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND
const STAGES = new Set<FactoryActivity["stage"]>(["preflight", "gates", "review", "fix", "landing"])

/** Repository-local, gitignored activity snapshot for the current run. */
export function factoryActivityPath(root: string, slug: string): string {
  return join(root, ".makina", "factory", slug, ACTIVITY_FILE)
}

/** Replace the activity snapshot atomically so the TUI never reads half a write. */
export async function writeFactoryActivity(
  root: string,
  slug: string,
  activity: FactoryActivity,
): Promise<void> {
  const path = factoryActivityPath(root, slug)
  await mkdir(join(root, ".makina", "factory", slug), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(activity), { mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Remove stale activity when a run ends or a new invocation starts. */
export async function clearFactoryActivity(root: string, slug: string): Promise<void> {
  await rm(factoryActivityPath(root, slug), { force: true })
}

/** Read a valid activity snapshot; malformed or missing state is simply unavailable. */
export async function readFactoryActivity(
  root: string,
  slug: string,
): Promise<FactoryActivity | undefined> {
  try {
    const value = JSON.parse(await readFile(factoryActivityPath(root, slug), "utf8")) as unknown
    return validActivity(value) ? value : undefined
  } catch {
    return undefined
  }
}

function validActivity(value: unknown): value is FactoryActivity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    STAGES.has(String(record.stage) as FactoryActivity["stage"]) &&
    typeof record.label === "string" &&
    record.label.trim() !== "" &&
    typeof record.completed === "number" &&
    Number.isSafeInteger(record.completed) &&
    record.completed >= 0 &&
    typeof record.total === "number" &&
    Number.isSafeInteger(record.total) &&
    record.total >= 0 &&
    typeof record.startedAt === "number" &&
    Number.isFinite(record.startedAt) &&
    typeof record.updatedAt === "number" &&
    Number.isFinite(record.updatedAt) &&
    typeof record.lastProgressAt === "number" &&
    Number.isFinite(record.lastProgressAt)
  )
}

/**
 * Estimate wall-clock remaining work from completed units and the elapsed
 * observation window. Unknown or unreasonably long estimates are unbounded.
 */
export function estimateRemainingMs(
  activity: FactoryActivity,
  now = Date.now(),
): number | undefined {
  if (activity.completed >= activity.total && activity.total > 0) return 0
  if (activity.total <= 0 || activity.completed <= 0) return undefined
  const observed = activity.lastProgressAt - activity.startedAt
  if (!Number.isFinite(observed) || observed < 0) return undefined
  const perUnit = observed / activity.completed
  const idle = now - activity.lastProgressAt
  if (idle > Math.max(perUnit * STALL_FACTOR, MAX_STALL_MS)) return undefined
  const remaining = perUnit * (activity.total - activity.completed) - idle
  if (!Number.isFinite(remaining) || remaining < 0) return 0
  return remaining <= MAX_REASONABLE_ETA_MS ? remaining : undefined
}

/** Compact duration for a progress line; hours are reduced to minutes when needed. */
export function formatDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / MILLISECONDS_PER_SECOND))
  if (seconds < SECONDS_PER_MINUTE) return `${seconds}s`
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE)
  if (minutes < MINUTES_PER_HOUR) return `${minutes}m ${seconds % SECONDS_PER_MINUTE}s`
  const hours = Math.floor(minutes / MINUTES_PER_HOUR)
  return `${hours}h ${minutes % MINUTES_PER_HOUR}m`
}

/** Human ETA label; ∞ means the remaining work is unknown or unreasonably large. */
export function formatRemaining(activity: FactoryActivity, now = Date.now()): string {
  if (activity.total <= 0) return "remaining ∞"
  if (activity.completed <= 0) return "estimating remaining"
  const remaining = estimateRemainingMs(activity, now)
  return remaining === undefined ? "remaining ∞" : `~${formatDuration(remaining)} remaining`
}

/** Shared activity line used by both the chat milestones and the TUI footer. */
export function renderActivity(activity: FactoryActivity, now = Date.now()): string {
  const count = activity.total > 0 ? ` ${activity.completed}/${activity.total}` : ""
  return `${activity.label}${count} · ${formatRemaining(activity, now)}`
}
