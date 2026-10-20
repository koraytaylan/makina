import { readFileSync } from "node:fs"
import {
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { join, posix } from "node:path"
import process from "node:process"
import { errorMessage } from "./errorMessage.ts"
import { writeFileAtomic } from "./fsPath.ts"
import {
  FACTORY_STATE_PATH,
  git,
  LOCAL_FACTORY_SETTINGS,
  MAKINA_DIR,
  OBJECT_ID_PATTERN,
} from "./git.ts"
import { noop } from "./noop.ts"
import { trailingNewlinesPattern } from "./patterns.ts"
import { INTEGRATION_CHECKOUT_NAME } from "./plan.ts"
import {
  CHECKPOINT_PHASES,
  type Checkpoint,
  isImplementationRole,
  SEVERITIES,
  TASK_STAGES,
  type TaskCheckpoint,
} from "./types.ts"

/** The checkpoint file name inside each plan's factory state directory. */
export const CHECKPOINT_FILE = "state.json"
/** Branch namespace of each plan's integration branch, `plan/<slug>`. */
export const PLAN_BRANCH_PREFIX = "plan/"
/** Branch namespace for isolated planning branches, `plans/<slug>`. */
export const PLANNING_BRANCH_PREFIX = "plans/"
/** Branch namespace of the host's per-task branches, `makina/<slug>/<task id>`. */
export const TASK_BRANCH_PREFIX = "makina/"
/** Directory under a plan's state directory that holds the run's worktrees. */
const WORKTREES_DIR = "wt"
const LOCK_STALE_MINUTES = 30
const MILLISECONDS_PER_MINUTE = 60_000
const LOCK_STALE_MS = LOCK_STALE_MINUTES * MILLISECONDS_PER_MINUTE
const TRAILING_SLASH_PATTERN = /\/$/u
/** A file name under the state directory; `git check-ignore` needs a path, not a directory. */
const FACTORY_STATE_PROBE = `${FACTORY_STATE_PATH}/${CHECKPOINT_FILE}`
/** `git check-ignore` exits 1 when none of the queried paths is ignored. */
const CHECK_IGNORE_NONE_IGNORED = 1
/** `git check-ignore -v -n` line: `<source>:<line>:<pattern>\t<path>`, empty fields when unmatched. */
const CHECK_IGNORE_LINE_PATTERN =
  /^(?<source>[^:\t]*):(?<line>\d*):(?<pattern>[^\t]*)\t(?<path>.*)$/u
/** Directory fsync is unsupported on some platforms and filesystems; durability then rests on rename. */
const UNSUPPORTED_DIRECTORY_SYNC_CODES = new Set(["EINVAL", "ENOTSUP", "EISDIR"])
const CHECKPOINT_PHASE_SET: ReadonlySet<string> = new Set(CHECKPOINT_PHASES)
const TASK_STAGE_SET: ReadonlySet<string> = new Set(TASK_STAGES)
const SEVERITY_SET: ReadonlySet<string> = new Set(SEVERITIES)

/** Test membership of a closed literal set, rejecting non-string values. */
function memberOf(set: ReadonlySet<string>, value: unknown): boolean {
  return typeof value === "string" && set.has(value)
}

/** A required persisted counter: a safe non-negative integer. */
function validCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

/** An optional persisted counter: absent, or a safe non-negative integer. */
function optionalCount(value: unknown): boolean {
  return value === undefined || validCount(value)
}

/** An optional persisted Git object ID: absent, or a full SHA-1 or SHA-256 hex ID. */
function optionalOid(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && OBJECT_ID_PATTERN.test(value))
}

/** An optional persisted session ID: absent, or a non-empty string. */
function optionalSessionId(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value !== "")
}

/** Signals an active lock owner or competing lock acquisition; callers must not start a run. */
export class LockHeldError extends Error {}

/** Repository-local directory for gitignored run state and worktrees. */
export function factoryDir(root: string): string {
  return join(root, FACTORY_STATE_PATH)
}

/**
 * Plan slugs that have local run state: the directory names under
 * `.makina/factory`, in listing order. A missing or unreadable state directory
 * yields none, so each caller applies its own liveness or ownership filter.
 */
export async function factoryRunSlugs(root: string): Promise<string[]> {
  const entries = await readdir(factoryDir(root), { withFileTypes: true }).catch(() => [])
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

/**
 * Directory names under the factory state directory, in listing order. Unlike the
 * best-effort factoryRunSlugs, only a missing state directory yields none; any other
 * listing failure is rethrown so repair scoping and record snapshots fail closed.
 * @throws {Error} When the state directory exists but cannot be listed.
 */
export async function factoryStateSlugs(root: string): Promise<string[]> {
  const entries = await readdir(factoryDir(root), { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return []
    },
  )
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

/** State directory for a validated plan slug. */
export function slugDir(root: string, slug: string): string {
  return join(factoryDir(root), slug)
}

/** A host-owned checkout: its worktree path and the branch checked out there. */
export interface OwnedCheckout {
  path: string
  branch: string
}

/** The integration branch a run of a validated plan slug owns. */
export function planBranchName(slug: string): string {
  return `${PLAN_BRANCH_PREFIX}${slug}`
}

/** The branch a run of a validated plan slug owns for one task. */
export function taskBranchName(slug: string, id: string): string {
  return `${TASK_BRANCH_PREFIX}${slug}/${id}`
}

/** The integration worktree a run of a validated plan slug owns. */
export function integrationWorktreePath(root: string, slug: string): string {
  return join(slugDir(root, slug), WORKTREES_DIR, INTEGRATION_CHECKOUT_NAME)
}

/** The worktree a run of a validated plan slug owns for one task. */
export function taskWorktreePath(root: string, slug: string, id: string): string {
  return join(slugDir(root, slug), WORKTREES_DIR, id)
}

/** The integration checkout, worktree and branch, a run of a validated plan slug owns. */
export function integrationCheckout(root: string, slug: string): OwnedCheckout {
  return { path: integrationWorktreePath(root, slug), branch: planBranchName(slug) }
}

/** The checkout, worktree and branch, a run of a validated plan slug owns for one task. */
export function taskCheckout(root: string, slug: string, id: string): OwnedCheckout {
  return { path: taskWorktreePath(root, slug, id), branch: taskBranchName(slug, id) }
}

/** Run lock path for a validated plan slug. */
function runLockPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "run.lock")
}

/**
 * Kill-switch marker for one run. The run-control stop monitor polls it and
 * immediately interrupts every role session through the host cancellation API;
 * scheduler checks of the same marker are only a secondary backstop, never the
 * point where a stop takes effect.
 */
export function stopRequestPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "stop.requested")
}

/** Every route that can write a run's kill-switch marker. */
export const STOP_SOURCES = ["dashboard", "chat", "kill-switch"] as const

/** The route that requested a run stop; it is recorded so the run names its actual cause. */
export type StopSource = (typeof STOP_SOURCES)[number]

const STOP_SOURCE_SET: ReadonlySet<string> = new Set(STOP_SOURCES)

/** Human description of each stop route, as it appears after {@link STOP_REASON_PREFIX}. */
const STOP_SOURCE_DESCRIPTIONS: Readonly<Record<StopSource, string>> = {
  dashboard: "the dashboard",
  chat: "/makina-stop-plan",
  "kill-switch": "the /makina-stop kill switch",
}

/** Description for a legacy timestamp-only or unreadable marker; it still stops the run. */
const UNATTRIBUTED_STOP_SOURCE = "an unattributed stop marker"

/** Prefix shared by every marker-driven stop reason, so the factory recognizes them all. */
const STOP_REASON_PREFIX = "stop requested from "

/**
 * Write the kill-switch marker for a live run so its stop monitor interrupts
 * every session at once; the marker records which route requested the stop.
 * It is replaced atomically through a sibling temporary file, so a concurrent
 * poll sees either no marker or a complete one and never credits a stop to an
 * unattributed, half-written marker.
 * A lock whose liveness cannot be decided (corrupt or ownerless) fails toward
 * stopping: the marker is still written, which is safe because a fresh run
 * clears any leftover marker when it acquires the lock.
 * @throws {Error} When no live run owns the lock, including a crashed run's stale lock.
 */
export async function requestStop(root: string, slug: string, source: StopSource): Promise<void> {
  // An indeterminate lock may still belong to a running factory, so it must stay stoppable.
  const live = await runLockIsLive(root, slug).catch(() => true)
  if (!live) {
    const stale = await stat(runLockPath(root, slug)).then(
      () => ` (stale lock at ${runLockPath(root, slug)})`,
      () => "",
    )
    throw new Error(`no active Makina run for ${slug}${stale}`)
  }
  await writeFileAtomic(
    stopRequestPath(root, slug),
    `${JSON.stringify({ source, requestedAt: Date.now() })}\n`,
  )
}

/**
 * Check for the kill-switch marker with one cheap stat: a missing marker is no
 * stop, while any other failure fails toward stopping, matching
 * {@link stopRequestReason}, so boundary checks and the stop monitor agree.
 */
export function stopRequested(root: string, slug: string): Promise<boolean> {
  return stat(stopRequestPath(root, slug)).then(
    () => true,
    (error: unknown) => (error as NodeJS.ErrnoException).code !== "ENOENT",
  )
}

/**
 * The stop reason a present kill-switch marker names, or undefined when no
 * marker exists. A legacy or unreadable marker still counts as a stop and is
 * reported as unattributed rather than credited to a route that did not send it.
 */
export async function stopRequestReason(root: string, slug: string): Promise<string | undefined> {
  let text: string
  try {
    text = await readFile(stopRequestPath(root, slug), "utf8")
  } catch (error) {
    return unreadableMarkerReason(error)
  }
  return stopReasonFor(markerSource(text))
}

/**
 * Synchronous {@link stopRequestReason} for a cause that must be named without
 * awaiting; it reads one small marker file only when a run is already stopping.
 */
export function stopRequestReasonSync(root: string, slug: string): string | undefined {
  let text: string
  try {
    text = readFileSync(stopRequestPath(root, slug), "utf8")
  } catch (error) {
    return unreadableMarkerReason(error)
  }
  return stopReasonFor(markerSource(text))
}

/** Whether an abort reason was produced from a kill-switch marker. */
export function isStopRequestReason(reason: string): boolean {
  return reason.startsWith(STOP_REASON_PREFIX)
}

/** A missing marker is no stop; any other read failure is still a stop, just unattributed. */
function unreadableMarkerReason(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : stopReasonFor(undefined)
}

function stopReasonFor(source: StopSource | undefined): string {
  return `${STOP_REASON_PREFIX}${source ? STOP_SOURCE_DESCRIPTIONS[source] : UNATTRIBUTED_STOP_SOURCE}`
}

function markerSource(text: string): StopSource | undefined {
  try {
    const { source } = JSON.parse(text) as { source?: unknown }
    return typeof source === "string" && STOP_SOURCE_SET.has(source)
      ? (source as StopSource)
      : undefined
  } catch {
    return undefined
  }
}

/** Remove a previous stop marker before resuming; a missing marker is harmless. */
async function clearStopRequest(root: string, slug: string): Promise<void> {
  await rm(stopRequestPath(root, slug), { force: true })
}

/**
 * Ensure committed ignore rules cover `.makina/factory/` and the local settings.
 * Returns true when an ignore file changed (the caller commits it on the base
 * branch before the run branches off it).
 */
export async function ensureGitignore(root: string): Promise<boolean> {
  // Older scaffolds un-ignored the local settings; drop that exception first so
  // the coverage probe below sees the repaired rules.
  const nestedChanged = await dropLegacySettingsException(root)
  const path = join(root, ".gitignore")
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return ""
  })
  const rules = text.split("\n").map((line) => line.trim().replace(TRAILING_SLASH_PATTERN, ""))
  const tracked = await trackedIgnoreCoverage(root)
  // Git cannot re-include a file below an excluded directory, so a whole-directory
  // rule covers both the factory state and the local settings.
  const directoryRules = [MAKINA_DIR, `/${MAKINA_DIR}`]
  const coversState =
    tracked.has(FACTORY_STATE_PROBE) ||
    rules.some((rule) =>
      [...directoryRules, FACTORY_STATE_PATH, `/${FACTORY_STATE_PATH}`].includes(rule),
    )
  const coversSettings =
    tracked.has(LOCAL_FACTORY_SETTINGS) ||
    rules.some((rule) =>
      [...directoryRules, LOCAL_FACTORY_SETTINGS, `/${LOCAL_FACTORY_SETTINGS}`].includes(rule),
    )
  if (coversState && coversSettings) return nestedChanged
  const missing = [
    ...(coversState ? [] : [`/${FACTORY_STATE_PATH}/`]),
    ...(coversSettings ? [] : [`/${LOCAL_FACTORY_SETTINGS}`]),
  ]
  const next =
    (text === "" ? "" : text.replace(trailingNewlinesPattern, "\n")) +
    `\n# Makina factory state and local settings\n${missing.join("\n")}\n`
  await writeFile(path, next)
  return true
}

/** Remove a legacy `!/factory.toml` exception from `.makina/.gitignore`; true when it changed. */
async function dropLegacySettingsException(root: string): Promise<boolean> {
  const nestedPath = join(root, MAKINA_DIR, ".gitignore")
  const nested = await readFile(nestedPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (nested === undefined) return false
  const lines = nested.split("\n")
  const filtered = lines.filter((line) => line.trim() !== "!/factory.toml")
  if (filtered.length === lines.length) return false
  await writeFile(nestedPath, filtered.join("\n"))
  return true
}

/**
 * Ask Git which factory paths a tracked, in-repository `.gitignore` ignores, so
 * nested scaffolds, wildcards and negations are evaluated exactly as Git does.
 * Per-user sources (`core.excludesFile`, `.git/info/exclude`) and untracked
 * ignore files are not shared with other checkouts and never count as coverage.
 * Outside a repository nothing counts, leaving the literal root rules to decide.
 */
async function trackedIgnoreCoverage(root: string): Promise<Set<string>> {
  const probe = await git(root, [
    "check-ignore",
    "--verbose",
    "--non-matching",
    "--no-index",
    "--",
    FACTORY_STATE_PROBE,
    LOCAL_FACTORY_SETTINGS,
  ])
  if (probe.code !== 0 && probe.code !== CHECK_IGNORE_NONE_IGNORED) return new Set()
  const matches = probe.stdout
    .split("\n")
    .map((line) => CHECK_IGNORE_LINE_PATTERN.exec(line)?.groups)
    .filter(
      (match) =>
        match?.source &&
        match.pattern &&
        !match.pattern.startsWith("!") &&
        !(posix.isAbsolute(match.source) || match.source.startsWith(".git/")) &&
        posix.basename(match.source) === ".gitignore",
    )
  const tracked = await Promise.all(
    matches.map(
      async (match) =>
        (await git(root, ["ls-files", "--error-unmatch", "--", String(match?.source)])).code === 0,
    ),
  )
  return new Set(matches.filter((_, index) => tracked[index]).map((match) => String(match?.path)))
}

/**
 * Read a resumable snapshot, returning undefined only when the file is missing.
 * Malformed state or a mismatched slug refuses the run rather than resetting it.
 */
export async function loadCheckpoint(root: string, slug: string): Promise<Checkpoint | undefined> {
  const path = join(slugDir(root, slug), CHECKPOINT_FILE)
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
    throw new Error(`refused: invalid factory checkpoint at ${path}: ${errorMessage(error)}`, {
      cause: error,
    })
  }
}

function validCheckpoint(value: unknown, slug: string): value is Checkpoint {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const strings = ["planDir", "baseBranch", "planBranch", "integrationWorktree"]
  return (
    record.slug === slug &&
    strings.every((key) => typeof record[key] === "string" && record[key] !== "") &&
    // `base` is passed to Git as a revision, so only a full object ID is accepted:
    // a ref name could move and an option-shaped value could be parsed as a flag.
    typeof record.base === "string" &&
    OBJECT_ID_PATTERN.test(record.base) &&
    memberOf(CHECKPOINT_PHASE_SET, record.phase) &&
    typeof record.startedAt === "number" &&
    Number.isFinite(record.startedAt) &&
    typeof record.updatedAt === "number" &&
    Number.isFinite(record.updatedAt) &&
    typeof record.tasks === "object" &&
    record.tasks !== null &&
    !Array.isArray(record.tasks) &&
    (record.stopReason === undefined || typeof record.stopReason === "string") &&
    (record.failureReason === undefined || typeof record.failureReason === "string") &&
    optionalOid(record.planApproved) &&
    optionalSessionId(record.invokingSessionID) &&
    validIntegrationProgress(record.integration) &&
    Object.values(record.tasks).every(validTaskCheckpoint)
  )
}

function validIntegrationProgress(value: unknown): boolean {
  if (value === undefined) return true
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    ["rounds", "stalled"].every((key) => validCount(record[key])) &&
    ["lastFindings", "sessionRecoveries", "reviewRecoveries", "amendmentAttempts"].every((key) =>
      optionalCount(record[key]),
    ) &&
    optionalOid(record.reviewedHead) &&
    (record.openFindings === undefined ||
      (Array.isArray(record.openFindings) && record.openFindings.every(validFinding))) &&
    (record.lastDetail === undefined || typeof record.lastDetail === "string")
  )
}

function validFinding(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.title === "string" &&
    record.title.trim() !== "" &&
    (record.severity === undefined || memberOf(SEVERITY_SET, record.severity)) &&
    ["file", "note", "fix"].every(
      (key) => record[key] === undefined || typeof record[key] === "string",
    )
  )
}

function validTaskCheckpoint(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const counters = ["transientRetries", "gateAttempts", "reviewAttempts", "mergeAttempts"]
  return (
    memberOf(TASK_STAGE_SET, record.stage) &&
    typeof record.worktree === "string" &&
    typeof record.branch === "string" &&
    validDeveloperState(record) &&
    (record.gateFailureFingerprint === undefined ||
      typeof record.gateFailureFingerprint === "string") &&
    (record.failureReason === undefined || typeof record.failureReason === "string") &&
    optionalOid(record.landingOid) &&
    optionalSessionId(record.reviewerSessionID) &&
    optionalSessionId(record.orchestratorSessionID) &&
    counters.every((key) => validCount(record[key]))
  )
}

function validDeveloperState(record: Record<string, unknown>): boolean {
  if (!optionalCount(record.developerFailureCount)) return false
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
    isImplementationRole(record.role) &&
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
 * Refresh updatedAt and capture the snapshot before queuing an atomic, durable file replacement.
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

/**
 * Replace the checkpoint file so a crash leaves either the previous or the new complete
 * snapshot: the temporary file is flushed before the rename, and the directory
 * entry is flushed after it so the rename itself survives power loss.
 */
async function writeCheckpoint(dir: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  const path = join(dir, `state-${crypto.randomUUID()}.json`)
  try {
    const file = await open(path, "wx")
    try {
      await file.writeFile(text)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(path, join(dir, CHECKPOINT_FILE))
  } finally {
    await rm(path, { force: true })
  }
  await syncDirectory(dir)
}

/** Flush a directory entry; platforms that cannot sync directories are tolerated. */
async function syncDirectory(dir: string): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(dir, "r")
    await handle.sync()
  } catch (error) {
    if (!UNSUPPORTED_DIRECTORY_SYNC_CODES.has(String((error as NodeJS.ErrnoException).code)))
      throw error
  } finally {
    await handle?.close()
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
  const lockPath = runLockPath(root, slug)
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
    // No live run owns the lock, so any marker is a leftover; clear it before the
    // lock becomes visible so a stop requested against this run always survives.
    await clearStopRequest(root, slug)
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

/** Parse a run lock's owner pid, failing closed on unreadable or malformed content. */
function lockOwnerPid(path: string, text: string): number {
  let owner: unknown
  try {
    owner = JSON.parse(text)
  } catch (error) {
    throw new LockHeldError(
      `refused: cannot parse owner of ${path} (${errorMessage(error)}); if no run is active, remove it`,
      { cause: error },
    )
  }
  const pid = (owner as { pid?: unknown } | null)?.pid
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new LockHeldError(
      `refused: cannot determine owner of ${path}; if no run is active, remove it`,
    )
  }
  return pid
}

/**
 * A lock acquired less than the stale age ago is live; an older lock is live while its
 * owner pid exists, including a process owned by another user (`EPERM`).
 * A live owner never expires solely because a long-running task exceeded the stale age.
 * @throws {LockHeldError} When an old lock's owner cannot be parsed, so callers fail closed.
 */
export async function runLockIsLive(root: string, slug: string): Promise<boolean> {
  const path = runLockPath(root, slug)
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info) return false
  if (Date.now() - info.mtimeMs < LOCK_STALE_MS) return true
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  // The owner may release the lock between the stat and the read.
  if (text === undefined) return false
  return pidIsLive(lockOwnerPid(path, text))
}

/**
 * Whether a process with this pid exists: `EPERM` (another user's process) counts as
 * live, `ESRCH` as dead, and any other probe error is rethrown so callers fail closed.
 */
export function pidIsLive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "EPERM") return true
    if (code === "ESRCH") return false
    throw error
  }
}
