import { readFileSync } from "node:fs"
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join, posix } from "node:path"
import process from "node:process"
import { STOP_COMMAND_NAME, STOP_PLAN_COMMAND_TEXT } from "./commandText.ts"
import { compareCodeUnits } from "./compare.ts"
import { errorMessage } from "./errorMessage.ts"
import {
  isMissingFileError,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  unlessMissing,
  writeFileAtomic,
} from "./fsPath.ts"
import {
  FACTORY_STATE_PATH,
  git,
  LOCAL_FACTORY_SETTINGS,
  MAKINA_DIR,
  OBJECT_ID_PATTERN,
} from "./git.ts"
import { parseJsonText, parseJsonTextOrError } from "./jsonSpans.ts"
import { trailingNewlinesPattern } from "./patterns.ts"
import { INTEGRATION_CHECKOUT_NAME } from "./plan.ts"
import {
  isFiniteNumber,
  isNonNegativeSafeInteger,
  isOptionalString,
  isPlainRecord,
  isPositiveSafeInteger,
} from "./record.ts"
import { createKeyedSerializer } from "./sequential.ts"
import { validTokenTotals } from "./tokenUsage.ts"
import {
  CHECKPOINT_PHASES,
  type Checkpoint,
  DEVELOPER_FAILURE_STAGES,
  isImplementationRole,
  SEVERITIES,
  TASK_STAGES,
  type TaskCheckpoint,
} from "./types.ts"

/** The checkpoint file name inside each plan's factory state directory. */
const CHECKPOINT_FILE = "state.json"
/** Refusal prefix of a checkpoint that cannot be read; no later load repairs it, so it never keeps a resume marker. */
const INVALID_CHECKPOINT_REFUSAL = "refused: invalid factory checkpoint"
/** Branch namespace of each plan's integration branch, `plan/<slug>`. */
const PLAN_BRANCH_PREFIX = "plan/"
/** Branch namespace for isolated planning branches, `plans/<slug>`. */
const PLANNING_BRANCH_PREFIX = "plans/"
/** Branch namespace of the host's per-task branches, `makina/<slug>/<task id>`. */
const TASK_BRANCH_PREFIX = "makina/"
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
const CHECKPOINT_PHASE_SET: ReadonlySet<string> = new Set(CHECKPOINT_PHASES)
const TASK_STAGE_SET: ReadonlySet<string> = new Set(TASK_STAGES)
const DEVELOPER_FAILURE_STAGE_SET: ReadonlySet<string> = new Set(DEVELOPER_FAILURE_STAGES)
const SEVERITY_SET: ReadonlySet<string> = new Set(SEVERITIES)

/** Test membership of a closed literal set, rejecting non-string values. */
function memberOf(set: ReadonlySet<string>, value: unknown): boolean {
  return typeof value === "string" && set.has(value)
}

/** An optional persisted counter: absent, or a safe non-negative integer. */
function optionalCount(value: unknown): boolean {
  return value === undefined || isNonNegativeSafeInteger(value)
}

/** An optional persisted token tally: absent, or whole non-negative counters only. */
function optionalTokens(value: unknown): boolean {
  return value === undefined || validTokenTotals(value)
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
class LockHeldError extends Error {}

/** Repository-local directory for gitignored run state and worktrees. */
function factoryDir(root: string): string {
  return join(root, FACTORY_STATE_PATH)
}

/**
 * Directory names under the factory state directory, in code-unit order. Only a
 * missing state directory yields none; any other listing failure is rethrown so
 * repair scoping and record snapshots fail closed.
 * @throws {Error} When the state directory exists but cannot be listed.
 */
async function factoryStateSlugs(root: string): Promise<string[]> {
  const entries = await unlessMissing(readdir(factoryDir(root), { withFileTypes: true }), [])
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compareCodeUnits)
}

/** State directory for a validated plan slug. */
function slugDir(root: string, slug: string): string {
  return join(factoryDir(root), slug)
}

/** A host-owned checkout: its worktree path and the branch checked out there. */
interface OwnedCheckout {
  path: string
  branch: string
}

/** The integration branch a run of a validated plan slug owns. */
function planBranchName(slug: string): string {
  return `${PLAN_BRANCH_PREFIX}${slug}`
}

/** The branch a run of a validated plan slug owns for one task. */
function taskBranchName(slug: string, id: string): string {
  return `${TASK_BRANCH_PREFIX}${slug}/${id}`
}

/** The integration worktree a run of a validated plan slug owns. */
function integrationWorktreePath(root: string, slug: string): string {
  return join(slugDir(root, slug), WORKTREES_DIR, INTEGRATION_CHECKOUT_NAME)
}

/** The worktree a run of a validated plan slug owns for one task. */
function taskWorktreePath(root: string, slug: string, id: string): string {
  return join(slugDir(root, slug), WORKTREES_DIR, id)
}

/** The integration checkout, worktree and branch, a run of a validated plan slug owns. */
function integrationCheckout(root: string, slug: string): OwnedCheckout {
  return { path: integrationWorktreePath(root, slug), branch: planBranchName(slug) }
}

/** The checkout, worktree and branch, a run of a validated plan slug owns for one task. */
function taskCheckout(root: string, slug: string, id: string): OwnedCheckout {
  return { path: taskWorktreePath(root, slug, id), branch: taskBranchName(slug, id) }
}

/** Run lock path for a validated plan slug. */
function runLockPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "run.lock")
}

/** Lock a failed run's automatic repair holds, so stop routes can reach it without a run lock. */
function selfRepairLockPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "self-repair.lock")
}

/**
 * Kill-switch marker for one run. The run-control stop monitor polls it and
 * immediately interrupts every role session through the host cancellation API;
 * scheduler checks of the same marker are only a secondary backstop, never the
 * point where a stop takes effect.
 */
function stopRequestPath(root: string, slug: string): string {
  return join(slugDir(root, slug), "stop.requested")
}

/** The per-run directory holding integration review and fix evidence. */
function reviewEvidenceDir(root: string, slug: string): string {
  return join(slugDir(root, slug), "reviews")
}

/** The run's ledger of accepted integration batch receipts, kept beside its review evidence. */
function reviewReceiptLedgerPath(root: string, slug: string): string {
  return join(reviewEvidenceDir(root, slug), "receipts.json")
}

/** Every route that can write a run's kill-switch marker. */
const STOP_SOURCES = ["dashboard", "chat", "kill-switch"] as const

/** The route that requested a run stop; it is recorded so the run names its actual cause. */
type StopSource = (typeof STOP_SOURCES)[number]

const STOP_SOURCE_SET: ReadonlySet<string> = new Set(STOP_SOURCES)

/** Human description of each stop route, as it appears after {@link STOP_REASON_PREFIX}. */
const STOP_SOURCE_DESCRIPTIONS: Readonly<Record<StopSource, string>> = {
  dashboard: "the dashboard",
  chat: `/${STOP_PLAN_COMMAND_TEXT.name}`,
  "kill-switch": `the /${STOP_COMMAND_NAME} kill switch`,
}

/** Description for a legacy timestamp-only or unreadable stop request; it still stops the run. */
const UNATTRIBUTED_STOP_SOURCE = "an unidentified source"

/** Prefix shared by every marker-driven stop reason, so the factory recognizes them all. */
const STOP_REASON_PREFIX = "stop requested from "

/**
 * Write the kill-switch marker for a live run, or a failed run under automatic
 * repair, so its stop monitor interrupts every session at once; the marker
 * records which route requested the stop.
 * It is replaced atomically through a sibling temporary file, so a concurrent
 * poll sees either no marker or a complete one and never credits a stop to an
 * unattributed, half-written marker.
 * A lock whose liveness cannot be decided (corrupt or ownerless) fails toward
 * stopping: the marker is still written, which is safe because a fresh run
 * clears any leftover marker when it acquires the lock.
 * @throws {Error} When no live run or automatic repair owns the plan, including a crashed run's stale lock.
 */
async function requestStop(root: string, slug: string, source: StopSource): Promise<void> {
  if (!(await runIsStoppable(root, slug))) {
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
function stopRequested(root: string, slug: string): Promise<boolean> {
  return stat(stopRequestPath(root, slug)).then(
    () => true,
    (error: unknown) => !isMissingFileError(error),
  )
}

/**
 * The stop reason a present kill-switch marker names, or undefined when no
 * marker exists. A legacy or unreadable marker still counts as a stop and is
 * reported as unattributed rather than credited to a route that did not send it.
 */
async function stopRequestReason(root: string, slug: string): Promise<string | undefined> {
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
function stopRequestReasonSync(root: string, slug: string): string | undefined {
  let text: string
  try {
    text = readFileSync(stopRequestPath(root, slug), "utf8")
  } catch (error) {
    return unreadableMarkerReason(error)
  }
  return stopReasonFor(markerSource(text))
}

/** Whether an abort reason was produced from a kill-switch marker. */
function isStopRequestReason(reason: string): boolean {
  return reason.startsWith(STOP_REASON_PREFIX)
}

/** A missing marker is no stop; any other read failure is still a stop, just unattributed. */
function unreadableMarkerReason(error: unknown): string | undefined {
  if (isMissingFileError(error)) {
    return undefined
  }
  return stopReasonFor(undefined)
}

function stopReasonFor(source: StopSource | undefined): string {
  let choice: string
  if (source) {
    choice = STOP_SOURCE_DESCRIPTIONS[source]
  } else {
    choice = UNATTRIBUTED_STOP_SOURCE
  }
  return `${STOP_REASON_PREFIX}${choice}`
}

function markerSource(text: string): StopSource | undefined {
  const value = parseJsonText(text)
  if (!isPlainRecord(value)) {
    return undefined
  }
  const { source } = value
  if (typeof source === "string" && STOP_SOURCE_SET.has(source)) {
    return source as StopSource
  }
  return undefined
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
async function ensureGitignore(root: string): Promise<boolean> {
  // Older scaffolds un-ignored the local settings; drop that exception first so
  // the coverage probe below sees the repaired rules.
  const nestedChanged = await dropLegacySettingsException(root)
  const path = join(root, ".gitignore")
  const text = await unlessMissing(readFile(path, "utf8"), "")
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
  if (coversState && coversSettings) {
    return nestedChanged
  }
  let choice2: string[]
  if (coversState) {
    choice2 = []
  } else {
    choice2 = [`/${FACTORY_STATE_PATH}/`]
  }
  let choice3: string[]
  if (coversSettings) {
    choice3 = []
  } else {
    choice3 = [`/${LOCAL_FACTORY_SETTINGS}`]
  }
  const missing = [...choice2, ...choice3]
  let choice4: string
  if (text === "") {
    choice4 = ""
  } else {
    choice4 = text.replace(trailingNewlinesPattern, "\n")
  }
  const next = `${choice4}\n# Makina factory state and local settings\n${missing.join("\n")}\n`
  await writeFile(path, next)
  return true
}

/** Remove a legacy `!/factory.toml` exception from `.makina/.gitignore`; true when it changed. */
async function dropLegacySettingsException(root: string): Promise<boolean> {
  const nestedPath = join(root, MAKINA_DIR, ".gitignore")
  const nested = await unlessMissing(readFile(nestedPath, "utf8"))
  if (nested === undefined) {
    return false
  }
  const lines = nested.split("\n")
  const filtered = lines.filter((line) => line.trim() !== "!/factory.toml")
  if (filtered.length === lines.length) {
    return false
  }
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
  if (probe.code !== 0 && probe.code !== CHECK_IGNORE_NONE_IGNORED) {
    return new Set()
  }
  const matches = probe.stdout
    .split("\n")
    .map((line) => CHECK_IGNORE_LINE_PATTERN.exec(line)?.groups)
    .filter(
      (match): match is Record<string, string> =>
        match !== undefined &&
        match.source !== "" &&
        match.pattern !== "" &&
        !match.pattern.startsWith("!") &&
        !(posix.isAbsolute(match.source) || match.source.startsWith(".git/")) &&
        posix.basename(match.source) === ".gitignore",
    )
  const tracked = await Promise.all(
    matches.map(
      async (match) =>
        (await git(root, ["ls-files", "--error-unmatch", "--", match.source])).code === 0,
    ),
  )
  return new Set(matches.filter((_, index) => tracked[index]).map((match) => match.path))
}

/**
 * Read a resumable snapshot, returning undefined only when the file is missing.
 * Malformed state or a mismatched slug refuses the run rather than resetting it.
 */
async function loadCheckpoint(root: string, slug: string): Promise<Checkpoint | undefined> {
  const path = join(slugDir(root, slug), CHECKPOINT_FILE)
  const text = await unlessMissing(readFile(path, "utf8"))
  if (text === undefined) {
    return undefined
  }
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed) {
    throw invalidCheckpoint(path, parsed.error)
  }
  if (!validCheckpoint(parsed.value, slug)) {
    throw invalidCheckpoint(path, new Error("invalid checkpoint shape"))
  }
  return parsed.value as Checkpoint
}

function invalidCheckpoint(path: string, cause: unknown): Error {
  return new Error(`${INVALID_CHECKPOINT_REFUSAL} at ${path}: ${errorMessage(cause)}`, { cause })
}

function validCheckpoint(value: unknown, slug: string): value is Checkpoint {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  const strings = ["planDir", "baseBranch", "planBranch", "integrationWorktree"]
  return (
    record.slug === slug &&
    strings.every((key) => typeof record[key] === "string" && record[key] !== "") &&
    // `base` is passed to Git as a revision, so only a full object ID is accepted:
    // a ref name could move and an option-shaped value could be parsed as a flag.
    typeof record.base === "string" &&
    OBJECT_ID_PATTERN.test(record.base) &&
    memberOf(CHECKPOINT_PHASE_SET, record.phase) &&
    isFiniteNumber(record.startedAt) &&
    isFiniteNumber(record.updatedAt) &&
    isPlainRecord(record.tasks) &&
    isOptionalString(record.stopReason) &&
    isOptionalString(record.failureReason) &&
    optionalTokens(record.integrationTokens) &&
    optionalOid(record.planApproved) &&
    optionalSessionId(record.invokingSessionID) &&
    validIntegrationProgress(record.integration) &&
    validBaselineGates(record.baselineGates) &&
    Object.values(record.tasks).every(validTaskCheckpoint)
  )
}

function validBaselineGates(value: unknown): boolean {
  return (
    value === undefined ||
    (isPlainRecord(value) && Object.values(value).every((passed) => typeof passed === "boolean"))
  )
}

function validIntegrationProgress(value: unknown): boolean {
  if (value === undefined) {
    return true
  }
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  return (
    ["rounds", "stalled"].every((key) => isNonNegativeSafeInteger(record[key])) &&
    ["lastFindings", "sessionRecoveries", "reviewRecoveries", "amendmentAttempts"].every((key) =>
      optionalCount(record[key]),
    ) &&
    optionalOid(record.reviewedHead) &&
    (record.openFindings === undefined ||
      (Array.isArray(record.openFindings) && record.openFindings.every(validCheckpointFinding))) &&
    isOptionalString(record.lastDetail) &&
    (record.pendingFix === undefined || typeof record.pendingFix === "boolean")
  )
}

function validCheckpointFinding(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  return (
    typeof record.title === "string" &&
    record.title.trim() !== "" &&
    (record.severity === undefined || memberOf(SEVERITY_SET, record.severity)) &&
    ["file", "note", "fix"].every((key) => isOptionalString(record[key])) &&
    (record.planRecord === undefined || record.planRecord === true)
  )
}

function validTaskCheckpoint(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  const counters = ["transientRetries", "gateAttempts", "reviewAttempts", "mergeAttempts"]
  return (
    memberOf(TASK_STAGE_SET, record.stage) &&
    typeof record.worktree === "string" &&
    typeof record.branch === "string" &&
    validDeveloperState(record) &&
    isOptionalString(record.gateFailureFingerprint) &&
    isOptionalString(record.failureReason) &&
    optionalOid(record.landingOid) &&
    ["startedAt", "finishedAt"].every(
      (key) => record[key] === undefined || isFiniteNumber(record[key]),
    ) &&
    optionalTokens(record.tokens) &&
    optionalSessionId(record.reviewerSessionID) &&
    optionalSessionId(record.orchestratorSessionID) &&
    counters.every((key) => isNonNegativeSafeInteger(record[key]))
  )
}

function validDeveloperState(record: Record<string, unknown>): boolean {
  if (
    !(
      optionalCount(record.developerFailureCount) &&
      optionalCount(record.amendmentAttempts) &&
      optionalCount(record.architectCorrections) &&
      optionalCount(record.gateCorrections) &&
      optionalCount(record.toolchainAmendments)
    )
  ) {
    return false
  }
  if (record.architectTakenOver !== undefined && typeof record.architectTakenOver !== "boolean") {
    return false
  }
  if (record.implementation !== undefined && !validImplementation(record.implementation)) {
    return false
  }
  const failures = record.developerFailures
  return (
    failures === undefined || (Array.isArray(failures) && failures.every(validDeveloperFailure))
  )
}

function validImplementation(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  return (
    isImplementationRole(record.role) &&
    typeof record.instructions === "string" &&
    typeof record.report === "string"
  )
}

function validDeveloperFailure(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false
  }
  const record = value
  return (
    memberOf(DEVELOPER_FAILURE_STAGE_SET, record.stage) &&
    ["instructions", "report", "evidence"].every((key) => typeof record[key] === "string")
  )
}

/** Serializes checkpoint writes per run directory; an idle run's queue removes itself. */
const checkpointWrites = createKeyedSerializer()

/**
 * Refresh updatedAt and capture the snapshot before queuing an atomic, durable file replacement.
 * Writes to the same run are serialized; a rejected write does not block later saves.
 */
function saveCheckpoint(root: string, checkpoint: Checkpoint): Promise<void> {
  const dir = slugDir(root, checkpoint.slug)
  checkpoint.updatedAt = Date.now()
  const text = `${JSON.stringify(checkpoint, null, 2)}\n`
  return checkpointWrites.run(dir, () => writeCheckpoint(dir, text))
}

/**
 * Replace the checkpoint file durably, so a crash or power loss leaves either the
 * previous or the new complete snapshot.
 */
async function writeCheckpoint(dir: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await writeFileAtomic(join(dir, CHECKPOINT_FILE), text, {
    durable: true,
    mode: PRIVATE_FILE_MODE,
  })
}

/** A newly registered task's state: no attempt spent and no checkout or branch assigned. */
function registeredTask(): TaskCheckpoint {
  return {
    stage: "registered",
    transientRetries: 0,
    gateAttempts: 0,
    reviewAttempts: 0,
    mergeAttempts: 0,
    worktree: "",
    branch: "",
  }
}

/** Return mutable task state, registering it in the checkpoint when first accessed. */
function taskState(checkpoint: Checkpoint, taskId: string): TaskCheckpoint {
  const existing = checkpoint.tasks[taskId]
  if (existing) {
    return existing
  }
  const state = registeredTask()
  checkpoint.tasks[taskId] = state
  return state
}

/**
 * Acquire a token-owned run lock, refusing live owners or competing acquisitions.
 * The returned asynchronous release is idempotent and never removes another owner's lock.
 * @throws {LockHeldError} When a run or lock acquisition already appears active.
 */
async function acquireLock(root: string, slug: string): Promise<() => Promise<void>> {
  const dir = slugDir(root, slug)
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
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
    // No live run owns the lock, so any marker is a leftover unless an automatic
    // repair, which takes this lock for its recovery, is the marker's target;
    // clear it before the lock becomes visible so a stop requested against this
    // run always survives.
    if (!(await selfRepairIsLive(root, slug).catch(() => true))) {
      await clearStopRequest(root, slug)
    }
    await rm(lockPath, { force: true })
    await writeFile(lockPath, `${JSON.stringify({ pid: process.pid, at: Date.now(), token })}\n`, {
      flag: "wx",
      mode: PRIVATE_FILE_MODE,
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

/**
 * A lock file's owner: its valid pid, the JSON parse failure, or content that parses
 * but names no positive safe-integer pid. Callers keep the parse/ownerless
 * difference to explain exactly why an owner cannot be determined.
 */
type LockOwner = { pid: number } | { parseError: unknown } | { ownerless: true }

/** Parse a lock file's JSON owner record; the single owner-pid validation rule. */
function parseLockOwner(text: string): LockOwner {
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed) {
    return { parseError: parsed.error }
  }
  const owner = parsed.value
  let pid: unknown
  if (isPlainRecord(owner)) {
    ;({ pid } = owner)
  } else {
    pid = undefined
  }
  if (!isPositiveSafeInteger(pid)) {
    return { ownerless: true }
  }
  return { pid }
}

/**
 * A lock naming a valid owner pid is live exactly while that process exists, including
 * a process owned by another user (`EPERM`), whatever the lock's age: a crashed owner
 * releases it immediately and a live owner never expires because a long task exceeded
 * the stale age. A lock without a parsable owner is live while younger than the stale
 * age, because its owner may still be writing it.
 * @throws {LockHeldError} Always for a lock at or past the stale age with no parsable owner
 *   pid, naming whether its JSON failed to parse or it names no valid pid, so callers fail closed.
 */
function runLockIsLive(root: string, slug: string): Promise<boolean> {
  return lockIsLive(runLockPath(root, slug))
}

/** Whether a failed run's automatic repair holds its lock, judged as {@link runLockIsLive} judges a run lock. */
function selfRepairIsLive(root: string, slug: string): Promise<boolean> {
  return lockIsLive(selfRepairLockPath(root, slug))
}

/**
 * Whether a stop can reach the plan: its run or its automatic repair is live.
 * A lock whose liveness cannot be decided may still belong to either, so it
 * counts as stoppable.
 */
async function runIsStoppable(root: string, slug: string): Promise<boolean> {
  const live = await Promise.all([
    runLockIsLive(root, slug).catch(() => true),
    selfRepairIsLive(root, slug).catch(() => true),
  ])
  return live.includes(true)
}

/**
 * Hold the automatic-repair lock of a failed run until the returned release;
 * the release removes only this holder's lock.
 * @throws {LockHeldError} When another automatic repair of the plan is live.
 */
async function acquireSelfRepairLock(root: string, slug: string): Promise<() => Promise<void>> {
  const path = selfRepairLockPath(root, slug)
  if (await selfRepairIsLive(root, slug)) {
    throw new LockHeldError(
      `an automatic repair appears active for plan '${slug}'; if it crashed, remove ${path}`,
    )
  }
  const token = crypto.randomUUID()
  await mkdir(slugDir(root, slug), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  await writeFileAtomic(path, `${JSON.stringify({ pid: process.pid, at: Date.now(), token })}\n`)
  return async () => {
    const owner = await readFile(path, "utf8").catch(() => "")
    if (owner.includes(token)) {
      await rm(path, { force: true })
    }
  }
}

async function lockIsLive(path: string): Promise<boolean> {
  const info = await unlessMissing(stat(path))
  if (!info) {
    return false
  }
  const text = await unlessMissing(readFile(path, "utf8"))
  // The owner may release the lock between the stat and the read.
  if (text === undefined) {
    return false
  }
  const owner = parseLockOwner(text)
  if ("pid" in owner) {
    return pidIsLive(owner.pid)
  }
  if (Date.now() - info.mtimeMs < LOCK_STALE_MS) {
    return true
  }
  if ("parseError" in owner) {
    throw new LockHeldError(
      `refused: cannot parse owner of ${path} (${errorMessage(owner.parseError)}); if no run is active, remove it`,
      { cause: owner.parseError },
    )
  }
  throw new LockHeldError(
    `refused: cannot determine owner of ${path}; if no run is active, remove it`,
  )
}

/**
 * Whether a process with this pid exists: `EPERM` (another user's process) counts as
 * live, `ESRCH` as dead, and any other probe error is rethrown so callers fail closed.
 */
function pidIsLive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === "EPERM") {
      return true
    }
    if (code === "ESRCH") {
      return false
    }
    throw error
  }
}

export type { StopSource }
export {
  acquireLock,
  acquireSelfRepairLock,
  CHECKPOINT_FILE,
  ensureGitignore,
  factoryDir,
  factoryStateSlugs,
  INVALID_CHECKPOINT_REFUSAL,
  integrationCheckout,
  integrationWorktreePath,
  isStopRequestReason,
  LOCK_STALE_MS,
  LockHeldError,
  loadCheckpoint,
  PLAN_BRANCH_PREFIX,
  PLANNING_BRANCH_PREFIX,
  parseLockOwner,
  pidIsLive,
  planBranchName,
  registeredTask,
  requestStop,
  reviewEvidenceDir,
  reviewReceiptLedgerPath,
  runIsStoppable,
  runLockIsLive,
  STOP_SOURCES,
  saveCheckpoint,
  selfRepairIsLive,
  slugDir,
  stopRequested,
  stopRequestPath,
  stopRequestReason,
  stopRequestReasonSync,
  TASK_BRANCH_PREFIX,
  taskBranchName,
  taskCheckout,
  taskState,
  taskWorktreePath,
}
