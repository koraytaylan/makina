import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { noop } from "./noop.ts"
import { trailingNewlinesPattern } from "./patterns.ts"
import type { Checkpoint, TaskCheckpoint } from "./types.ts"

const LOCK_STALE_MINUTES = 30
const MILLISECONDS_PER_MINUTE = 60_000
const LOCK_STALE_MS = LOCK_STALE_MINUTES * MILLISECONDS_PER_MINUTE
const TRAILING_SLASH_PATTERN = /\/$/u
const COMMIT_OID_PATTERN = /^[0-9a-f]{40}$/u

/** Signals an active lock owner or competing lock acquisition; callers must not start a run. */
export class LockHeldError extends Error {}

/** Repository-local directory for gitignored run state and worktrees. */
export function factoryDir(root: string): string {
  return join(root, ".makina", "factory")
}

/** State directory for a validated plan slug. */
export function slugDir(root: string, slug: string): string {
  return join(factoryDir(root), slug)
}

/** Stop marker observed by the scheduler at safe lifecycle boundaries. */
export function stopRequestPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "stop.requested")
}

/** Write a cooperative stop marker; refuse when the run lock is absent. */
export async function requestStop(root: string, slug: string): Promise<void> {
  await stat(join(slugDir(root, slug), "run.lock")).catch(() => {
    throw new Error(`no active Makina run for ${slug}`)
  })
  await mkdir(slugDir(root, slug), { recursive: true })
  await writeFile(stopRequestPath(root, slug), `${Date.now()}\n`)
}

/** Check for a cooperative stop marker; an unavailable marker is treated as absent. */
export function stopRequested(root: string, slug: string): Promise<boolean> {
  return stat(stopRequestPath(root, slug)).then(
    () => true,
    () => false,
  )
}

/** Remove a previous stop marker before resuming; a missing marker is harmless. */
export async function clearStopRequest(root: string, slug: string): Promise<void> {
  await rm(stopRequestPath(root, slug), { force: true })
}

/**
 * Ensure the repository's `.gitignore` covers `.makina/factory/`.
 * Returns true when a line was appended (the caller commits it on the base
 * branch before the run branches off it).
 */
export async function ensureGitignore(root: string): Promise<boolean> {
  const path = join(root, ".gitignore")
  let text = ""
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    text = ""
  }
  const rules = text.split("\n").map((line) => line.trim().replace(TRAILING_SLASH_PATTERN, ""))
  const coversState = rules.some((rule) =>
    [".makina", "/.makina", ".makina/factory", "/.makina/factory"].includes(rule),
  )
  const coversSettings = rules.some((rule) =>
    [".makina/factory.toml", "/.makina/factory.toml"].includes(rule),
  )
  let changed = false
  if (!(coversState && coversSettings)) {
    const missing = [
      ...(coversState ? [] : ["/.makina/factory/"]),
      ...(coversSettings ? [] : ["/.makina/factory.toml"]),
    ]
    const next =
      (text === "" ? "" : text.replace(trailingNewlinesPattern, "\n")) +
      `\n# Makina factory state and local settings\n${missing.join("\n")}\n`
    await writeFile(path, next)
    changed = true
  }
  // Older scaffolds un-ignored the local settings; drop that exception so the
  // model/role settings never dirty the checkout.
  const nestedPath = join(root, ".makina", ".gitignore")
  const nested = await readFile(nestedPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (nested !== undefined) {
    const lines = nested.split("\n")
    const filtered = lines.filter((line) => line.trim() !== "!/factory.toml")
    if (filtered.length !== lines.length) {
      await writeFile(nestedPath, filtered.join("\n"))
      changed = true
    }
  }
  return changed
}

/**
 * Read a resumable snapshot, returning undefined only when the file is missing.
 * Malformed state or a mismatched slug refuses the run rather than resetting it.
 */
export async function loadCheckpoint(root: string, slug: string): Promise<Checkpoint | undefined> {
  const path = join(slugDir(root, slug), "state.json")
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text)
    if (!validCheckpoint(value, slug)) {
      throw new Error("invalid checkpoint shape")
    }
    return value as Checkpoint
  } catch (error) {
    throw new Error(`refused: invalid factory checkpoint at ${path}: ${String(error)}`)
  }
}

function validCheckpoint(value: unknown, slug: string): value is Checkpoint {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const strings = ["planDir", "baseBranch", "base", "planBranch", "integrationWorktree"]
  const phases = ["registered", "running", "stopping", "stopped", "integrating", "landed", "failed"]
  return (
    record.slug === slug &&
    strings.every((key) => typeof record[key] === "string" && record[key] !== "") &&
    phases.includes(String(record.phase)) &&
    typeof record.startedAt === "number" &&
    Number.isFinite(record.startedAt) &&
    typeof record.updatedAt === "number" &&
    Number.isFinite(record.updatedAt) &&
    typeof record.tasks === "object" &&
    record.tasks !== null &&
    !Array.isArray(record.tasks) &&
    (record.stopReason === undefined || typeof record.stopReason === "string") &&
    (record.failureReason === undefined || typeof record.failureReason === "string") &&
    validIntegrationProgress(record.integration) &&
    Object.values(record.tasks).every(validTaskCheckpoint)
  )
}

function validIntegrationProgress(value: unknown): boolean {
  if (value === undefined) return true
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    ["rounds", "stalled"].every(
      (key) =>
        typeof record[key] === "number" && Number.isSafeInteger(record[key]) && record[key] >= 0,
    ) &&
    (record.lastFindings === undefined ||
      (typeof record.lastFindings === "number" &&
        Number.isSafeInteger(record.lastFindings) &&
        record.lastFindings >= 0)) &&
    (record.sessionRecoveries === undefined ||
      (typeof record.sessionRecoveries === "number" &&
        Number.isSafeInteger(record.sessionRecoveries) &&
        record.sessionRecoveries >= 0)) &&
    (record.reviewRecoveries === undefined ||
      (typeof record.reviewRecoveries === "number" &&
        Number.isSafeInteger(record.reviewRecoveries) &&
        record.reviewRecoveries >= 0)) &&
    (record.reviewedHead === undefined ||
      (typeof record.reviewedHead === "string" && COMMIT_OID_PATTERN.test(record.reviewedHead))) &&
    (record.openFindings === undefined ||
      (Array.isArray(record.openFindings) && record.openFindings.every(validFinding))) &&
    (record.lastDetail === undefined || typeof record.lastDetail === "string")
  )
}

function validFinding(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const severities = ["blocker", "major", "minor"]
  return (
    typeof record.title === "string" &&
    record.title.trim() !== "" &&
    (record.severity === undefined || severities.includes(String(record.severity))) &&
    ["file", "note", "fix"].every(
      (key) => record[key] === undefined || typeof record[key] === "string",
    )
  )
}

function validTaskCheckpoint(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const stages = ["registered", "develop", "architect", "gate", "review", "land", "done", "failed"]
  const counters = ["transientRetries", "gateAttempts", "reviewAttempts", "mergeAttempts"]
  return (
    stages.includes(String(record.stage)) &&
    typeof record.worktree === "string" &&
    typeof record.branch === "string" &&
    validDeveloperState(record) &&
    (record.gateFailureFingerprint === undefined ||
      typeof record.gateFailureFingerprint === "string") &&
    (record.failureReason === undefined || typeof record.failureReason === "string") &&
    counters.every(
      (key) =>
        typeof record[key] === "number" && Number.isSafeInteger(record[key]) && record[key] >= 0,
    )
  )
}

function validDeveloperState(record: Record<string, unknown>): boolean {
  const count = record.developerFailureCount
  if (
    count !== undefined &&
    (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
  )
    return false
  if (record.architectTakenOver !== undefined && typeof record.architectTakenOver !== "boolean")
    return false
  if (record.implementation !== undefined && !validImplementation(record.implementation))
    return false
  const failures = record.developerFailures
  return (
    failures === undefined || (Array.isArray(failures) && failures.every(validDeveloperFailure))
  )
}

function validImplementation(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    (record.role === "developer" || record.role === "architect") &&
    typeof record.instructions === "string" &&
    typeof record.report === "string"
  )
}

function validDeveloperFailure(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    (record.stage === "develop" || record.stage === "gate" || record.stage === "review") &&
    ["instructions", "report", "evidence"].every((key) => typeof record[key] === "string")
  )
}

const checkpointWrites = new Map<string, Promise<void>>()

/**
 * Refresh updatedAt and capture the snapshot before queuing an atomic file replacement.
 * Writes to the same run are serialized; a rejected write does not block later saves.
 */
export function saveCheckpoint(root: string, checkpoint: Checkpoint): Promise<void> {
  const dir = slugDir(root, checkpoint.slug)
  checkpoint.updatedAt = Date.now()
  const text = `${JSON.stringify(checkpoint, null, 2)}\n`
  const pending = (checkpointWrites.get(dir) ?? Promise.resolve()).then(() =>
    writeCheckpoint(dir, text),
  )
  const tail = pending.catch(noop)
  checkpointWrites.set(dir, tail)
  return pending.finally(() => {
    if (checkpointWrites.get(dir) === tail) checkpointWrites.delete(dir)
  })
}

async function writeCheckpoint(dir: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  const path = join(dir, `state-${crypto.randomUUID()}.json`)
  try {
    await writeFile(path, text, { flag: "wx" })
    await rename(path, join(dir, "state.json"))
  } finally {
    await rm(path, { force: true })
  }
}

/** Return mutable task state, registering it in the checkpoint when first accessed. */
export function taskState(checkpoint: Checkpoint, taskId: string): TaskCheckpoint {
  const existing = checkpoint.tasks[taskId]
  if (existing) {
    return existing
  }
  const state: TaskCheckpoint = {
    stage: "registered",
    transientRetries: 0,
    gateAttempts: 0,
    reviewAttempts: 0,
    mergeAttempts: 0,
    worktree: "",
    branch: "",
  }
  checkpoint.tasks[taskId] = state
  return state
}

/**
 * Acquire a token-owned run lock, refusing live owners or competing acquisitions.
 * The returned asynchronous release is idempotent and never removes another owner's lock.
 * @throws {LockHeldError} When a run or lock acquisition already appears active.
 */
export async function acquireLock(root: string, slug: string): Promise<() => Promise<void>> {
  const dir = slugDir(root, slug)
  await mkdir(dir, { recursive: true })
  const lockPath = join(dir, "run.lock")
  const guard = join(dir, "lock.guard")
  await mkdir(guard).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") {
      throw new LockHeldError(
        `lock acquisition is active for '${slug}'; if it crashed, remove ${guard}`,
      )
    }
    throw error
  })
  const token = crypto.randomUUID()
  try {
    if (await runLockIsLive(root, slug)) {
      throw new LockHeldError(
        `a makina run appears active for plan '${slug}'; if it crashed, remove ${lockPath}`,
      )
    }
    await rm(lockPath, { force: true })
    await writeFile(lockPath, `${JSON.stringify({ pid: process.pid, at: Date.now(), token })}\n`, {
      flag: "wx",
    })
  } finally {
    await rm(guard, { recursive: true })
  }
  let released = false
  return async () => {
    if (released) {
      return
    }
    released = true
    const owner = await readFile(lockPath, "utf8").catch(() => "")
    if (owner.includes(token)) {
      await rm(lockPath, { force: true })
    }
  }
}

/** A live owner never expires solely because a long-running task exceeded the stale age. */
export async function runLockIsLive(root: string, slug: string): Promise<boolean> {
  const path = join(slugDir(root, slug), "run.lock")
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info) return false
  if (Date.now() - info.mtimeMs < LOCK_STALE_MS) return true
  const owner = JSON.parse(await readFile(path, "utf8")) as { pid?: number }
  if (!Number.isInteger(owner.pid) || (owner.pid ?? 0) <= 0) {
    throw new Error(`refused: cannot determine owner of ${path}`)
  }
  try {
    process.kill(owner.pid!, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
    throw error
  }
}
