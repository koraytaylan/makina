/**
 * Kill-switch control for plan approvals running as host-owned background
 * work. Each approval registers a lock naming its server process under the
 * per-user Makina state root (outside every repository); the TUI kill switch
 * finds live approvals there and writes a stop marker that the approval's
 * watcher turns into an aborted signal, so the proof run unwinds and nothing
 * lands. Factory runs keep their own markers under `.makina/factory/`.
 */
import { mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { makinaStateHome, repoKey } from "./drafts.ts"
import { errorMessage } from "./errorMessage.ts"
import { ignoreRejection, noop } from "./noop.ts"

const APPROVAL_STOP_POLL_INTERVAL_MS = 500
const LOCK_SUFFIX = ".lock"
const STOP_SUFFIX = ".stop"
/** Abort reason recorded when the kill switch stops an approval. */
export const APPROVAL_STOP_REASON = "plan approval stopped by the Makina kill switch"

/** A running approval the kill switch can stop; `lockError` marks an unverifiable lock. */
export interface ApprovalStopTarget {
  token: string
  lockError?: string
}

/** A registered approval's cancellation signal and its release. */
export interface ApprovalControl {
  /** Aborted by the kill switch's stop marker or by the parent signal. */
  signal: AbortSignal
  /** Stop watching and remove this approval's lock and marker; idempotent. */
  dispose: () => Promise<void>
}

/** Per-repository directory holding live approval locks and stop markers. */
export function approvalControlDir(root: string): string {
  return join(makinaStateHome(), "approval", repoKey(root))
}

function lockPath(root: string, token: string): string {
  return join(approvalControlDir(root), `${token}${LOCK_SUFFIX}`)
}

/** Stop marker for one approval; its watcher aborts the approval once it appears. */
export function approvalStopPath(root: string, token: string): string {
  return join(approvalControlDir(root), `${token}${STOP_SUFFIX}`)
}

/**
 * Register an approval and watch for its stop marker. The returned signal
 * aborts when the kill switch requests a stop or the parent signal aborts;
 * callers must dispose the control once the approval settles.
 */
export async function startApprovalControl(
  root: string,
  parent: AbortSignal,
  pollIntervalMs = APPROVAL_STOP_POLL_INTERVAL_MS,
): Promise<ApprovalControl> {
  const token = crypto.randomUUID()
  await mkdir(approvalControlDir(root), { recursive: true })
  await writeFile(
    lockPath(root, token),
    `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`,
    {
      flag: "wx",
      mode: 0o600,
    },
  )
  const controller = new AbortController()
  const onParentAbort = (): void => controller.abort(parent.reason)
  if (parent.aborted) onParentAbort()
  else parent.addEventListener("abort", onParentAbort, { once: true })
  const poll = setInterval(() => {
    ignoreRejection(
      stat(approvalStopPath(root, token)).then(
        () => controller.abort(new Error(APPROVAL_STOP_REASON)),
        () => undefined,
      ),
    )
  }, pollIntervalMs)
  let disposed = false
  return {
    signal: controller.signal,
    dispose: async () => {
      if (disposed) return
      disposed = true
      clearInterval(poll)
      parent.removeEventListener("abort", onParentAbort)
      await rm(lockPath(root, token), { force: true })
      await rm(approvalStopPath(root, token), { force: true })
      // Leave no empty per-repository directory behind; another live approval keeps it.
      await rmdir(approvalControlDir(root)).catch(noop)
    },
  }
}

/**
 * Approvals whose lock names a live process, or whose lock cannot be judged;
 * an unverifiable lock fails toward stopping, so it never hides a live approval.
 */
export async function liveApprovals(root: string): Promise<ApprovalStopTarget[]> {
  const entries = await readdir(approvalControlDir(root)).catch(
    (error: NodeJS.ErrnoException): string[] => {
      if (error.code === "ENOENT") return []
      throw error
    },
  )
  const tokens = entries
    .filter((entry) => entry.endsWith(LOCK_SUFFIX))
    .map((entry) => entry.slice(0, -LOCK_SUFFIX.length))
  const probed = await Promise.all(
    tokens.map(async (token): Promise<ApprovalStopTarget | undefined> => {
      try {
        return (await approvalIsLive(root, token)) ? { token } : undefined
      } catch (error) {
        return { token, lockError: errorMessage(error) }
      }
    }),
  )
  return probed.filter((target): target is ApprovalStopTarget => target !== undefined)
}

/**
 * Write the stop marker for a live approval.
 * @throws {Error} When the approval's lock is gone, so a finished approval is never reported stopped.
 */
export async function requestApprovalStop(root: string, token: string): Promise<void> {
  const present = await stat(lockPath(root, token)).then(
    () => true,
    () => false,
  )
  if (!present) throw new Error("the plan approval already finished")
  await writeFile(approvalStopPath(root, token), `${Date.now()}\n`)
}

/**
 * Whether an approval lock names a running process; a vanished lock is not live.
 * @throws {Error} When the lock's owner cannot be parsed or probed.
 */
async function approvalIsLive(root: string, token: string): Promise<boolean> {
  const path = lockPath(root, token)
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (text === undefined) return false
  let pid: unknown
  try {
    pid = (JSON.parse(text) as { pid?: unknown } | null)?.pid
  } catch (error) {
    throw new Error(`cannot parse ${path}: ${errorMessage(error)}`, { cause: error })
  }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0)
    throw new Error(`cannot determine the owner of ${path}`)
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ESRCH") return false
    if (code === "EPERM") return true
    throw error
  }
}
