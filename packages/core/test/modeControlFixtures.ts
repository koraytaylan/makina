/**
 * What the suites of the watch's control share: one checkout, the watch's files beside its record,
 * its lock's guard, the lock a watch whose process is gone left, the live watch as a listing shows
 * it, and what a lock that cannot be verified is said to be.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { type ModeTarget, watchRecordPath } from "../src/modeControl.ts"
import { repositoryIdentity } from "../src/stateHome.ts"
import { rejectionOf } from "./httpServer.ts"

const STARTED_AT = 1_700_000_000_000

/** The checkout whose watch the suites register; no repository is there, so it is its own identity. */
export const MODE_ROOT = "/checkout/mode-control"
/** Fast marker polling so a requested stop is observed well inside the test window. */
export const POLL_INTERVAL_MS = 10
export const POLLING = { pollIntervalMs: POLL_INTERVAL_MS }
/** Largest Linux pid limit plus one: no process can own it, so its lock is dead. */
export const UNUSED_PID = 4_194_305
/** The record that the watch of {@link MODE_ROOT} is on. */
export const RECORD = { root: MODE_ROOT, sessionId: "ses_watch", startedAt: STARTED_AT }
/** The one live watch as a listing shows it. */
export const LIVE_WATCH: ModeTarget = { kind: "watch", token: "watch", lockError: undefined }

/** A parent signal that never aborts. */
export function never(): AbortSignal {
  return new AbortController().signal
}

/** The watch's lock and its stop marker, which sit beside its record. */
export function watchFile(name: string): string {
  return join(dirname(watchRecordPath(MODE_ROOT)), name)
}

/** The guard of the watch's lock: beside the directory of the watch's files, named for it and the lock. */
export function watchGuard(): string {
  const directory = dirname(watchRecordPath(MODE_ROOT))
  return join(dirname(directory), `${basename(directory)}.watch.lock.guard`)
}

/** The lock of a watch whose process no longer exists. */
export async function plantDeadWatch(): Promise<void> {
  await mkdir(dirname(watchRecordPath(MODE_ROOT)), { recursive: true })
  await writeFile(watchFile("watch.lock"), JSON.stringify({ pid: UNUSED_PID, at: 1 }))
}

/** What a look says of the lock at `lock` when it holds no owner. */
export function ownerlessLockText(lock: string): string {
  return `the lock ${lock} holds no owner; remove it if no makina process is at work on it`
}

/** What the holder of the guard of the lock at `lock` is said to be doing, in the refusal of a guard that stayed held. */
export function atWorkOnLockText(lock: string): string {
  return `another process is at work on the lock ${lock}`
}

/**
 * Plant, as the lock of the watch of `checkout`'s repository, a lock that holds no owner, which no
 * look can verify. Answers what every surface says of it, in place of calling it a running watch.
 */
export async function plantUnverifiableWatch(checkout: string): Promise<string> {
  const directory = dirname(watchRecordPath(await repositoryIdentity(checkout)))
  const lock = join(directory, "watch.lock")
  await mkdir(directory, { recursive: true })
  await writeFile(lock, "{}")
  return `a watch may be running for this repository, and its lock cannot be verified: ${ownerlessLockText(lock)}`
}

/**
 * Plant, as the lock of an auto mode of `checkout`'s repository, a lock that holds no owner. Answers
 * what every surface says of it, in place of calling it a running auto mode.
 */
export async function plantUnverifiableAutoMode(checkout: string): Promise<string> {
  const watchDirectory = dirname(watchRecordPath(await repositoryIdentity(checkout)))
  const directory = join(dirname(dirname(watchDirectory)), "auto", basename(watchDirectory))
  const lock = join(directory, "planted.lock")
  await mkdir(directory, { recursive: true })
  await writeFile(lock, "{}")
  return `auto mode may be running for this repository, and its lock cannot be verified: ${ownerlessLockText(lock)}`
}

/** The message `work` is refused or fails with. */
export async function refusalOf(work: Promise<unknown>): Promise<string> {
  return ((await rejectionOf(work, "refusal")) as Error).message
}
