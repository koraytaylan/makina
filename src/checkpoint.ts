import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { noop } from "./noop.ts"
import { trailingNewlinesPattern } from "./patterns.ts"
import type { Checkpoint, TaskCheckpoint } from "./types.ts"

const LOCK_STALE_MINUTES = 30
const MILLISECONDS_PER_MINUTE = 60_000
const MILLISECONDS_PER_SECOND = 1000
const LOCK_STALE_MS = LOCK_STALE_MINUTES * MILLISECONDS_PER_MINUTE

export class LockHeldError extends Error {}

export function factoryDir(root: string): string {
  return join(root, ".makina", "factory")
}

export function slugDir(root: string, slug: string): string {
  return join(factoryDir(root), slug)
}

export function stopRequestPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "stop.requested")
}

/** Ask an active run to stop before it schedules more tasks. */
export async function requestStop(root: string, slug: string): Promise<void> {
  await stat(join(slugDir(root, slug), "run.lock")).catch(() => {
    throw new Error(`no active Makina run for ${slug}`)
  })
  await mkdir(slugDir(root, slug), { recursive: true })
  await writeFile(stopRequestPath(root, slug), `${Date.now()}\n`)
}

export function stopRequested(root: string, slug: string): Promise<boolean> {
  return stat(stopRequestPath(root, slug)).then(
    () => true,
    () => false,
  )
}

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
  } catch {
    text = ""
  }
  const covers = text.split("\n").some((line) => {
    const rule = line.trim()
    return (
      rule === "/.makina" ||
      rule === ".makina" ||
      rule === "/.makina/factory" ||
      rule === ".makina/factory" ||
      rule === "/.makina/factory/" ||
      rule === ".makina/factory/"
    )
  })
  if (covers) {
    return false
  }
  const next =
    (text === "" ? "" : text.replace(trailingNewlinesPattern, "\n")) +
    "\n# Makina factory state\n/.makina/factory/\n"
  await writeFile(path, next)
  return true
}

export async function loadCheckpoint(root: string, slug: string): Promise<Checkpoint | undefined> {
  const path = join(slugDir(root, slug), "state.json")
  try {
    const text = await readFile(path, "utf8")
    return JSON.parse(text) as Checkpoint
  } catch {
    return undefined
  }
}

export async function saveCheckpoint(root: string, checkpoint: Checkpoint): Promise<void> {
  const dir = slugDir(root, checkpoint.slug)
  await mkdir(dir, { recursive: true })
  checkpoint.updatedAt = Date.now()
  await writeFile(join(dir, "state.json"), `${JSON.stringify(checkpoint, null, 2)}\n`)
}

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

/** Acquire the run lock, refusing when a live run already holds it. */
export async function acquireLock(root: string, slug: string): Promise<() => Promise<void>> {
  const dir = slugDir(root, slug)
  await mkdir(dir, { recursive: true })
  const lockPath = join(dir, "run.lock")
  try {
    const info = await stat(lockPath)
    const age = Date.now() - info.mtimeMs
    if (age < LOCK_STALE_MS) {
      throw new LockHeldError(
        `a makina run appears active for plan '${slug}' (lock age ${Math.round(age / MILLISECONDS_PER_SECOND)}s); if it crashed, remove ${lockPath}`,
      )
    }
  } catch (error) {
    if (error instanceof LockHeldError) {
      throw error
    }
  }
  await writeFile(lockPath, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`)
  let released = false
  return async () => {
    if (released) {
      return
    }
    released = true
    await rm(lockPath, { force: true }).catch(noop)
  }
}
