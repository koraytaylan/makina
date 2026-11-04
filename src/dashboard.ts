import type { Dirent } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import { loadCheckpoint, PLANNING_BRANCH_PREFIX } from "./checkpoint.ts"
import { runLockIsLive, selfRepairIsLive } from "./checkpointLock.ts"
import { stopRequested } from "./checkpointStop.ts"
import { APPROVE_COMMAND_NAME } from "./commandText.ts"
import { compareCodeUnits } from "./compare.ts"
import type { WaveTask } from "./dashboardWaves.ts"
import { truncateReason } from "./dashboardWaves.ts"
import { draftsDir } from "./drafts.ts"
import { errorMessage, plainFailureCause } from "./errorMessage.ts"
import { isMissingFileError } from "./fsPath.ts"
import { branchExists, tryRepositoryRoot } from "./git.ts"
import {
  markdownFileCandidatePattern,
  planDirectoryPattern,
  planTitlePattern,
  trailingPeriodPattern,
} from "./patterns.ts"
import { normalizeTaskStatus, readFrontmatter } from "./plan.ts"
import {
  PLANNING_RECORD_EXTENSION,
  type PlanningRecordBase,
  planningDirectory,
  planningRecordBases,
  readPlanningRecord,
} from "./planningBranch.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import {
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  planDirPath,
  planDocOrder,
  plansDirPath,
  TASK_PACKETS_DIRECTORY,
} from "./planPaths.ts"
import { repositoryIdentity } from "./stateHome.ts"
import { type PlanStatusRecord, planStatusRecordFromText } from "./status.ts"
import { sumTokens, type TokenTotals, totalTokens } from "./tokenUsage.ts"
import type { Checkpoint, TaskCheckpoint, TaskStatus } from "./types.ts"

/**
 * Tolerant task display record; unknown status keeps malformed or historical
 * packets visible. The loader guarantees that `dependsOn` holds the raw string
 * dependency entries in source order (missing or non-array metadata becomes
 * []), that `workstream` is present only for string metadata, preserved
 * verbatim including empty or whitespace values, and that `gated` is present
 * (true) only for legacy gated packets, which the factory never runs or counts.
 */
interface DashboardTask extends WaveTask {
  /** Exact plan-relative packet path, including for duplicate or malformed IDs. */
  filePath: string
}

/** Markdown document body paired with its plan-relative path for dashboard selection. */
interface DashboardFile {
  path: string
  /** File text; empty both for an empty file and for one whose read failed (see `unreadable`). */
  content: string
  /** Why the file exists but could not be read, so it is never shown as merely empty. */
  unreadable?: string
}

/**
 * Host run state shared by the dashboard and the footer, derived from lock
 * liveness, the checkpoint phase and the cooperative stop marker. `unverified`
 * means a run lock exists whose owner cannot be determined; like the host's
 * lock acquisition, displays treat it as possibly live (fail closed).
 * `repairing` is a failed run whose automatic repair holds its self-repair lock.
 */
type RunState =
  | "running"
  | "integrating"
  | "stopping"
  | "stopped"
  | "failed"
  | "repairing"
  | "landed"
  | "interrupted"
  | "unverified"

/** User-facing run vocabulary; every TUI surface renders a run state through this one table. */
const RUN_STATE_LABELS = {
  running: "running",
  integrating: "running",
  stopping: "stop requested",
  stopped: "stopped",
  failed: "failed",
  repairing: "repairing",
  landed: "complete",
  interrupted: "interrupted",
  unverified: "lock unverified",
} as const satisfies Record<RunState, string>

/** Run states in which a live run is doing host work: activity is reported and no state suffix is shown. */
const LIVE_RUN_STATES: ReadonlySet<RunState> = new Set(["running", "integrating"])

/** Run states whose status names the cause (the stop, failure or lock reason), so an ended run is never unexplained. */
const REASON_RUN_STATES: ReadonlySet<RunState> = new Set([
  "stopped",
  "failed",
  "interrupted",
  "unverified",
])

/**
 * The one cause every TUI surface shows for a run: an unverifiable lock first,
 * then the checkpoint's stop and failure reasons, and finally why host records
 * (the checkpoint, or plan documents and packets) could not be read.
 */
function runReason(
  lockError: string | undefined,
  checkpoint: Pick<Checkpoint, "stopReason" | "failureReason"> | undefined,
  readError?: string,
): string | undefined {
  return lockError ?? checkpoint?.stopReason ?? checkpoint?.failureReason ?? readError
}

/** Display label of a run state, or "not started" when no run has been observed. */
type RunStateLabel = (typeof RUN_STATE_LABELS)[RunState] | "not started"

/** Display snapshot combining plan documents, optional checkpoint state, and observed liveness. */
interface DashboardPlan {
  slug: string
  title: string
  status: string
  progress: string
  outcome: string
  scope: string
  tasks: DashboardTask[]
  files: DashboardFile[]
  /** True for any proposal that must be approved before it can run. */
  staged: boolean
  /** Pending batch's branch; approval remains an explicit command outside the dashboard. */
  planningBranch?: string
  /**
   * Present (true) only on an entry standing in for unreadable host records (a
   * planning record or a plan directory listing); it is never a proposal or a
   * runnable plan, and `checkpointError` carries the cause.
   */
  invalidRecord?: true
  checkpoint?: Checkpoint
  /** Wall-clock time since the run first started, frozen at its last save once it is no longer live. */
  elapsedMs?: number
  /** Tokens spent by every task and integration role of the run, once any turn reported usage. */
  tokens?: TokenTotals
  /**
   * Unreadable host state isolated to this entry: an invalid factory
   * checkpoint, an invalid planning record, or a plan directory listing that
   * failed (several such causes are joined when invalid-record entries merge).
   */
  checkpointError?: string
  /** Why the run lock's owner could not be verified, when execution is "lock unverified". */
  lockError?: string
  /**
   * Why some plan documents or directories could not be read, kept apart from
   * `checkpointError` so an unreadable document never relabels the run state.
   */
  readError?: string
  /** Runtime label inferred from locks and checkpoints, independent of document status text. */
  execution: RunStateLabel
}

/** Completion counts for non-gated tasks, combining packet status with checkpoint state. */
interface TaskCompletionCounts {
  completed: number
  total: number
}

/** Run state plus the reason a present lock could not be verified, if any. */
interface ObservedRunState {
  state: RunState
  lockError?: string
}

/**
 * The packet file name of a direct `tasks/<file>.md` path, matched exactly as the
 * strict loader lists packets: the lowercase `tasks/` directory and any extension case.
 */
function taskPacketFile(path: string): string | undefined {
  const [directory, file, nested] = path.split("/")
  if (
    directory === TASK_PACKETS_DIRECTORY &&
    nested === undefined &&
    file !== undefined &&
    markdownFileCandidatePattern.test(file)
  ) {
    return file
  }
  return undefined
}

/**
 * True only for a direct `tasks/<file>.md` packet; markdown nested deeper under
 * `tasks/` is an ordinary plan document, never a task, so it stays listed.
 */
function isTaskPacketPath(path: string): boolean {
  return taskPacketFile(path) !== undefined
}

/** Entry identity and labels for a directory whose listing failed for a reason other than absence. */
interface UnreadableDirectory {
  slug: string
  title: string
  status: string
  label: string
}

const UNREADABLE_PLANNING_DIRECTORY: UnreadableDirectory = {
  slug: `${PLANNING_BRANCH_PREFIX}planning-records`,
  title: "Planning records unreadable",
  status: "Unreadable planning records",
  label: "planning records",
}
const UNREADABLE_PUBLISHED_PLANS: UnreadableDirectory = {
  slug: "published-plans",
  title: "Published plans unreadable",
  status: "Unreadable plans directory",
  label: "published plans",
}
const UNREADABLE_LEGACY_DRAFTS: UnreadableDirectory = {
  slug: "legacy-drafts",
  title: "Legacy drafts unreadable",
  status: "Unreadable drafts directory",
  label: "legacy drafts",
}

function taskStatus(value: unknown): TaskStatus | "unknown" {
  return normalizeTaskStatus(value) ?? "unknown"
}

const stageStatus: Record<TaskCheckpoint["stage"], TaskStatus> = {
  registered: "todo",
  develop: "in_progress",
  architect: "in_progress",
  gate: "in_progress",
  review: "in_review",
  land: "in_review",
  done: "done",
  failed: "failed",
}

/** Tolerant display record of one packet; unlike the strict plan loader it never throws. */
function displayTask(
  file: string,
  text: string,
  checkpoint?: Checkpoint,
  end?: number,
): DashboardTask {
  let frontmatter: Record<string, unknown> = {}
  try {
    frontmatter = readFrontmatter(text)?.meta ?? {}
  } catch {
    // Keep malformed/historical packets visible in the dashboard.
  }
  let id: string
  if (typeof frontmatter.id === "string") {
    ;({ id } = frontmatter)
  } else {
    id = file.replace(markdownFileCandidatePattern, "")
  }
  const taskRecord = checkpoint?.tasks[id]
  const runStage = taskRecord?.stage
  let elapsedMs: number | undefined
  if (taskRecord && end !== undefined) {
    elapsedMs = taskElapsedMs(taskRecord, end)
  } else {
    elapsedMs = undefined
  }
  const publishedStatus = taskStatus(frontmatter.status)
  const { title: declaredTitle } = frontmatter
  let title = file
  if (typeof declaredTitle === "string") {
    title = declaredTitle
  }
  return {
    id,
    filePath: `${TASK_PACKETS_DIRECTORY}/${file}`,
    title,
    status: displayedStatus(publishedStatus, runStage),
    ...(runStage && { stage: runStage }),
    ...(elapsedMs !== undefined && { elapsedMs }),
    ...(taskRecord?.tokens && totalTokens(taskRecord.tokens) > 0 && { tokens: taskRecord.tokens }),
    dependsOn: dependencyNames(frontmatter.depends_on),
    ...(typeof frontmatter.workstream === "string" && { workstream: frontmatter.workstream }),
    ...(frontmatter.gated === true && { gated: true as const }),
  }
}

/** The status a packet shows: its published status, unless a live run stage still owns it. */
function displayedStatus(
  published: DashboardTask["status"],
  runStage: Checkpoint["tasks"][string]["stage"] | undefined,
): DashboardTask["status"] {
  if (published === "done" || !runStage) {
    return published
  }
  return stageStatus[runStage]
}

/** The `depends_on` entries of a packet that are strings; anything else is no dependency. */
function dependencyNames(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry) => typeof entry === "string")
  }
  return []
}

/** Parse the direct `tasks/*.md` packets among a plan's documents in filename order. */
function packetTasks(
  files: readonly DashboardFile[],
  checkpoint?: Checkpoint,
  end?: number,
): DashboardTask[] {
  return files
    .flatMap((document) => {
      const file = taskPacketFile(document.path)
      if (file === undefined) {
        return []
      }
      return [{ file, content: document.content }]
    })
    .toSorted((left, right) => compareCodeUnits(left.file, right.file))
    .map(({ file, content }) => displayTask(file, content, checkpoint, end))
}

/** Display tasks plus why some packets could not be read, so a partial read is never silent. */
interface PlanTaskRead {
  tasks: DashboardTask[]
  /** Present when the packets directory or a packet failed for a reason other than absence. */
  readError?: string
}

/**
 * Read a plan's task packets tolerantly for display: only frontmatter is parsed,
 * and malformed packets stay visible instead of failing the whole plan. Only
 * absence (a plan or packet removed mid-read) is silent; any other failure is
 * reported in `readError`, and an unreadable packet stays listed with unknown status.
 */
async function readPlanTasks(planDir: string): Promise<PlanTaskRead> {
  const { files, readError } = await readPlanFiles(planDir, TASK_PACKETS_DIRECTORY)
  return { tasks: packetTasks(files), ...(readError && { readError }) }
}

/** Count runnable tasks complete, including landed work from an earlier run. */
function taskCompletionCounts(
  tasks: readonly { id: string; gated?: boolean; status?: string }[],
  checkpointTasks: Record<string, { stage: string } | undefined>,
): TaskCompletionCounts {
  const runnable = tasks.filter((task) => !task.gated)
  return {
    completed: runnable.filter(
      (task) => task.status === "done" || checkpointTasks[task.id]?.stage === "done",
    ).length,
    total: runnable.length,
  }
}

/**
 * Wall-clock time a task has been worked on: first start to landing or failure,
 * or to `end` (now for a live run, the last checkpoint save otherwise) while it
 * is unsettled. A settled task from before timing was recorded has none.
 */
function taskElapsedMs(state: TaskCheckpoint, end: number): number | undefined {
  if (state.startedAt === undefined) {
    return undefined
  }
  const settled = state.stage === "done" || state.stage === "failed"
  let finish = state.finishedAt
  if (finish === undefined && !settled) {
    finish = end
  }
  if (finish === undefined) {
    return undefined
  }
  return Math.max(0, finish - state.startedAt)
}

/** Wall-clock time since the run first started, to `end` (see {@link taskElapsedMs}). */
function runElapsedMs(checkpoint: Pick<Checkpoint, "startedAt">, end: number): number {
  return Math.max(0, end - checkpoint.startedAt)
}

/** Tokens spent by every task and by the integration roles, or undefined while none were reported. */
function runTokens(
  checkpoint: Pick<Checkpoint, "tasks" | "integrationTokens">,
): TokenTotals | undefined {
  const sum = sumTokens([
    ...Object.values(checkpoint.tasks).map((task) => task.tokens),
    checkpoint.integrationTokens,
  ])
  if (totalTokens(sum) > 0) {
    return sum
  }
  return undefined
}

/**
 * The clock end tasks are timed to (now while the run may be live, its last
 * save otherwise) and the plan-level time and token fields of a loaded run.
 */
function runMetrics(
  checkpoint: Checkpoint | undefined,
  execution: RunStateLabel,
): { end: number; metrics: Pick<DashboardPlan, "elapsedMs" | "tokens"> } {
  if (!checkpoint) {
    return { end: Date.now(), metrics: {} }
  }
  let end: number
  if (executionMayBeLive(execution)) {
    end = Date.now()
  } else {
    end = checkpoint.updatedAt
  }
  const tokens = runTokens(checkpoint)
  return {
    end,
    metrics: { elapsedMs: runElapsedMs(checkpoint, end), ...(tokens && { tokens }) },
  }
}

/**
 * Probe the host run lock and derive the shared run state. A lock whose owner
 * cannot be determined is reported as `unverified` with its cause rather than
 * silently mapped to a dead run; the invoking chat's activity is never evidence.
 */
async function observeRunState(
  root: string,
  slug: string,
  checkpoint: Checkpoint | undefined,
): Promise<ObservedRunState> {
  let live: boolean
  try {
    live = await runLockIsLive(root, slug)
  } catch (error) {
    return { state: "unverified", lockError: plainFailureCause(error) }
  }
  if (live) {
    if (checkpoint?.phase === "stopping" || (await stopRequested(root, slug))) {
      return { state: "stopping" }
    }
    let choice9: "running" | "integrating"
    if (checkpoint?.phase === "integrating") {
      choice9 = "integrating"
    } else {
      choice9 = "running"
    }
    return { state: choice9 }
  }
  const phase = checkpoint?.phase
  if (phase === "failed" && (await selfRepairIsLive(root, slug).catch(() => true))) {
    if (await stopRequested(root, slug)) {
      return { state: "stopping" }
    }
    return { state: "repairing" }
  }
  if (phase === "stopped" || phase === "failed" || phase === "landed") {
    return { state: phase }
  }
  return { state: "interrupted" }
}

/** True when a run may still be active, so starting another is refused. */
function executionMayBeLive(execution: RunStateLabel): boolean {
  return (
    execution === "running" ||
    execution === "repairing" ||
    execution === "stop requested" ||
    execution === "lock unverified"
  )
}

/** Resolve a TUI location to the checkout root that owns `.makina` state; other paths are kept. */
async function checkoutRoot(directory: string): Promise<string> {
  return (await tryRepositoryRoot(directory)) ?? directory
}

/** The directory a plan's documents are read from: its planning branch's checkout, a staged draft or the plans. */
function planDocumentDirectory(
  root: string,
  slug: string,
  staged: boolean,
  source?: { directory: string; branch: string },
): string {
  if (source) {
    return planDirPath(source.directory, slug)
  }
  if (staged) {
    return join(draftsDir(root), slug)
  }
  return join(plansDirPath(root), slug)
}

/** A published plan's checkpoint; a staged draft has none, and a failed read is reported as its error. */
async function readPlanCheckpoint(
  root: string,
  slug: string,
  staged: boolean,
): Promise<{ checkpoint?: Checkpoint; checkpointError?: string }> {
  if (staged) {
    return {}
  }
  try {
    return { checkpoint: await loadCheckpoint(root, slug) }
  } catch (error) {
    return { checkpointError: checkpointFailureText(error) }
  }
}

/** The observed run state of a published plan; a staged draft is never observed. */
function observedRunOf(
  root: string,
  slug: string,
  staged: boolean,
  checkpoint: Checkpoint | undefined,
): Promise<ObservedRunState | undefined> {
  if (staged) {
    return Promise.resolve(undefined)
  }
  return observeRunState(root, slug, checkpoint)
}

/** The progress line: the task completion counts of a checkpointed plan, else the STATUS.md progress field. */
function planProgress(
  checkpoint: Checkpoint | undefined,
  tasks: readonly DashboardTask[],
  statusText: string,
): string {
  if (checkpoint) {
    return formatTaskCompletionCounts(taskCompletionCounts(tasks, checkpoint.tasks))
  }
  return statusField(statusText, "Progress")
}

async function readPlan(
  root: string,
  slug: string,
  staged: boolean,
  source?: { directory: string; branch: string },
): Promise<DashboardPlan> {
  const [{ checkpoint, checkpointError }, { files, readError }] = await Promise.all([
    readPlanCheckpoint(root, slug, staged),
    readPlanFiles(planDocumentDirectory(root, slug, staged, source)),
  ])
  // Judge the status from the STATUS.md this poll already read, never a second, possibly newer read.
  const statusFile = files.find((file) => file.path === PLAN_STATUS_DOCUMENT)
  const statusText = statusFile?.content ?? ""
  const heading = statusText.match(planTitlePattern)
  const observed = await observedRunOf(root, slug, staged, checkpoint)
  const execution = planExecution(observed?.state, checkpoint, checkpointError)
  const { end, metrics } = runMetrics(checkpoint, execution)
  const tasks = packetTasks(files, checkpoint, end)
  return {
    slug,
    title: heading?.[1]?.trim() || slug,
    status: (staged && "Draft — staged") || planStatusLabel(planStatusRecordOf(statusFile)),
    progress: planProgress(checkpoint, tasks, statusText),
    outcome: statusField(statusText, "Outcome"),
    scope: files.find((file) => file.path === PLAN_SCOPE_DOCUMENT)?.content ?? "",
    tasks,
    files,
    staged,
    // A planning-branch proposal awaits approval rather than sitting as a legacy staged draft.
    ...(source && { planningBranch: source.branch, status: "Pending approval" }),
    checkpoint,
    ...metrics,
    ...(checkpointError && { checkpointError }),
    ...(observed?.lockError && { lockError: observed.lockError }),
    ...(readError && { readError }),
    execution,
  }
}

function planExecution(
  state: RunState | undefined,
  checkpoint: Checkpoint | undefined,
  checkpointError: string | undefined,
): RunStateLabel {
  if (state === undefined) {
    return "not started"
  }
  if (!checkpoint && state === "interrupted") {
    if (checkpointError) {
      return "failed"
    }
    return "not started"
  }
  return RUN_STATE_LABELS[state]
}

function formatTaskCompletionCounts(progress: TaskCompletionCounts): string {
  return `${progress.completed}/${progress.total} tasks`
}

/**
 * The status the dependency gate reads (frontmatter first, then the legacy
 * bullet), so the dashboard never contradicts what releases dependents; an
 * unrecognized value shows as authored and an unreadable record names its code.
 */
/** The status record of a plan's STATUS.md as {@link readPlanFiles} read it. */
function planStatusRecordOf(file: DashboardFile | undefined): PlanStatusRecord {
  if (!file) {
    return { kind: "absent" }
  }
  if (file.unreadable !== undefined) {
    return { kind: "unreadable", code: file.unreadable }
  }
  return planStatusRecordFromText(file.content)
}

function planStatusLabel(record: PlanStatusRecord): string {
  if (record.kind === "status") {
    return record.status
  }
  if (record.kind === "unreadable") {
    return `unreadable (${record.code})`
  }
  let authored: string | undefined
  if (record.kind === "unrecognized") {
    authored = record.raw ?? record.invalid
  } else {
    authored = undefined
  }
  return authored ?? "—"
}

/** A free-text legacy `- **Name:**` bullet, without its trailing period. */
function statusField(statusText: string, name: string): string {
  const match = statusText.match(new RegExp(`^- \\*\\*${name}:\\*\\*\\s*(.+)$`, "mu"))
  return match?.[1]?.trim().replace(trailingPeriodPattern, "") ?? "—"
}

/**
 * A checkpoint that cannot be read, in plain words: its parser or shape message names the state
 * path, so only the errno words are shown.
 */
function checkpointFailureText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  if (typeof code === "string") {
    return plainFailureCause(error)
  }
  return "the checkpoint is invalid"
}

/**
 * The kind of a plan read failure, named in plain words. The raw message is
 * never shown: it carries the errno code and an absolute path.
 */
type PlanReadFailure = "permission" | "missing" | "other"

/** The plain-words sentence for each kind of plan read failure. */
const PLAN_READ_FAILURE_TEXT: Readonly<Record<PlanReadFailure, string>> = {
  permission: "could not read the plan files (permission denied)",
  missing: "a plan file is missing",
  other: "could not read the plan files",
}

/** The kind of a plan read failure, from its errno code. */
function planReadFailureOf(error: unknown): PlanReadFailure {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  if (code === "EACCES" || code === "EPERM") {
    return "permission"
  }
  if (code === "ENOENT") {
    return "missing"
  }
  return "other"
}

async function readDocument(path: string): Promise<
  | {
      content: string
      unreadable?: { cause: string; failure: PlanReadFailure }
    }
  | undefined
> {
  try {
    return { content: await readFile(path, "utf8") }
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined
    }
    return {
      content: "",
      unreadable: { cause: plainFailureCause(error), failure: planReadFailureOf(error) },
    }
  }
}

/**
 * The plan-level summary of read failures in plain words, or undefined when
 * everything was read. The most specific cause present is named: permission
 * first, then any other read failure, then a missing file.
 */
function planReadError(failures: ReadonlySet<PlanReadFailure>): string | undefined {
  for (const failure of ["permission", "other", "missing"] as const) {
    if (failures.has(failure)) {
      return PLAN_READ_FAILURE_TEXT[failure]
    }
  }
  return undefined
}

/**
 * Every markdown document under a plan directory, in review order. Each
 * directory and file fails in isolation: absence (a plan removed between
 * listing and reading) is silent, while any other failure keeps the readable
 * documents, marks an unreadable file instead of showing it as empty, and is
 * named in `readError`. A `subdirectory` limits the read to its direct documents.
 */
async function readPlanFiles(
  dir: string,
  subdirectory = "",
): Promise<{ files: DashboardFile[]; readError?: string }> {
  const failures = new Set<PlanReadFailure>()
  const paths: string[] = []
  const walk = async (absolute: string, prefix: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(absolute, { withFileTypes: true })
    } catch (error) {
      if (!isMissingFileError(error)) {
        failures.add(planReadFailureOf(error))
      }
      return
    }
    await Promise.all(
      entries.map(async (entry) => {
        let path: string
        if (prefix) {
          path = `${prefix}/${entry.name}`
        } else {
          path = entry.name
        }
        if (entry.isDirectory() && subdirectory === "") {
          await walk(join(absolute, entry.name), path)
        } else if (entry.isFile() && markdownFileCandidatePattern.test(entry.name)) {
          paths.push(path)
        }
      }),
    )
  }
  await walk(join(dir, subdirectory), subdirectory)
  const files = await Promise.all(
    planDocOrder(paths).map(async (path): Promise<DashboardFile[]> => {
      const read = await readDocument(join(dir, path))
      if (read === undefined) {
        return []
      }
      if (read.unreadable === undefined) {
        return [{ path, content: read.content }]
      }
      failures.add(read.unreadable.failure)
      return [{ path, content: "", unreadable: read.unreadable.cause }]
    }),
  )
  const readError = planReadError(failures)
  return { files: files.flat(), ...(readError && { readError }) }
}

/** One unreadable planning record, kept visible instead of blanking the dashboard. */
interface InvalidPlanningRecord {
  file: string
  cause: string
}

/**
 * Read pending planning batches for display only. Unlike the strict planning
 * reader, each record fails in isolation, and approved records are dropped
 * before any Git probe so retained approvals cost nothing per poll. Every
 * checkout's planning directory is listed, so batches authored from linked
 * worktrees or saved under legacy per-checkout keys stay visible.
 */
async function readPendingPlanningRecords(
  root: string,
): Promise<{ batches: PlanningRecord[]; invalid: DashboardPlan[] }> {
  const { bases, invalid } = await displayPlanningRecordBases(root)
  const listings = await Promise.all(bases.map((base) => readPendingPlanningBase(root, base)))
  // Bases are distinct, so valid records cannot repeat (each names its own
  // directory), but unlistable bases share the stand-in slug and same-named
  // invalid files share one visible slug; such entries merge into one whose
  // cause names every distinct failure, so no checkout's cause is hidden.
  return {
    batches: listings.flatMap((listing) => listing.batches),
    invalid: mergeInvalidRecordPlans([
      ...invalid,
      ...listings.flatMap((listing) => listing.invalid),
    ]),
  }
}

/** Separates the distinct causes of invalid entries merged under one slug. */
const MERGED_CAUSE_SEPARATOR = "; "

/**
 * Merge invalid entries sharing one slug into the first of them, whose cause
 * becomes every distinct cause, de-duplicated and sorted by code unit so the
 * merged text is deterministic whatever order the bases were listed in.
 */
function mergeInvalidRecordPlans(plans: readonly DashboardPlan[]): DashboardPlan[] {
  const bySlug = new Map<string, { plan: DashboardPlan; causes: Set<string> }>()
  for (const plan of plans) {
    const kept = bySlug.get(plan.slug) ?? { plan, causes: new Set<string>() }
    if (plan.checkpointError !== undefined) {
      kept.causes.add(plan.checkpointError)
    }
    bySlug.set(plan.slug, kept)
  }
  return [...bySlug.values()].map(({ plan, causes }) => {
    if (causes.size <= 1) {
      return plan
    }
    return {
      ...plan,
      checkpointError: [...causes].toSorted(compareCodeUnits).join(MERGED_CAUSE_SEPARATOR),
    }
  })
}

/**
 * The planning directories to display. A non-repository root still shows the
 * records under its own checkout key. When a repository's checkouts cannot be
 * enumerated, its shared-identity and own directories are still listed beside
 * one entry naming the failure, so no batch disappears over a hidden cause.
 */
async function displayPlanningRecordBases(
  root: string,
): Promise<{ bases: PlanningRecordBase[]; invalid: DashboardPlan[] }> {
  try {
    return { bases: await planningRecordBases(root), invalid: [] }
  } catch (error) {
    const own = { base: planningDirectory(root), repository: root }
    if ((await tryRepositoryRoot(root).catch(() => undefined)) === undefined) {
      return { bases: [own], invalid: [] }
    }
    const repository = await repositoryIdentity(root).catch(() => root)
    const shared = { base: planningDirectory(repository), repository }
    let choice13: { base: string; repository: string }[]
    if (shared.base === own.base) {
      choice13 = [own]
    } else {
      choice13 = [shared, own]
    }
    return {
      bases: choice13,
      invalid: [unreadableDirectoryPlan(UNREADABLE_PLANNING_DIRECTORY, error)],
    }
  }
}

/** One planning directory's pending batches; only a missing directory reads as empty. */
async function readPendingPlanningBase(
  root: string,
  { base, repository }: PlanningRecordBase,
): Promise<{ batches: PlanningRecord[]; invalid: DashboardPlan[] }> {
  let entries: string[]
  try {
    entries = await readdir(base)
  } catch (error) {
    let choice14: DashboardPlan[]
    if (isMissingFileError(error)) {
      choice14 = []
    } else {
      choice14 = [unreadableDirectoryPlan(UNREADABLE_PLANNING_DIRECTORY, error)]
    }
    return {
      batches: [],
      invalid: choice14,
    }
  }
  const results = await Promise.all(
    entries
      .filter((entry) => entry.endsWith(PLANNING_RECORD_EXTENSION))
      .toSorted(compareCodeUnits)
      .map((file) =>
        readPendingPlanningRecord(root, repository, base, file).then(
          (batch) => ({ batch }),
          (error: unknown) => ({ invalid: { file, cause: planningRecordCause(file, error) } }),
        ),
      ),
  )
  return {
    batches: results.flatMap((result) => {
      if ("batch" in result && result.batch) {
        return [result.batch]
      }
      return []
    }),
    invalid: results.flatMap((result) => {
      if ("invalid" in result) {
        return [invalidPlanningRecordPlan(result.invalid)]
      }
      return []
    }),
  }
}

/**
 * A pending batch from the strict planning reader, or undefined once approved
 * or when its branch is gone; branches are shared, so `root` answers for every checkout.
 */
async function readPendingPlanningRecord(
  root: string,
  repository: string | undefined,
  base: string,
  file: string,
): Promise<PlanningRecord | undefined> {
  const batch = await readPlanningRecord(repository, base, file)
  if (batch.approvedOid) {
    return undefined
  }
  if (await branchExists(root, batch.branch)) {
    return batch
  }
  return undefined
}

/**
 * The cause shown after the dashboard's own `invalid planning record: <file>:`
 * prefix, without the strict reader's equivalent prefix repeated inside it.
 */
function planningRecordCause(file: string, error: unknown): string {
  const message = errorMessage(error)
  const prefix = `invalid planning record ${file}: `
  if (message.startsWith(prefix)) {
    return message.slice(prefix.length)
  }
  return message
}

/**
 * A visible, never-runnable stand-in for unreadable host records. It stays
 * `staged` so every run path refuses it, and `invalidRecord` keeps it from
 * being presented as a legacy draft or pending proposal.
 */
function invalidRecordPlan(entry: {
  slug: string
  title: string
  status: string
  reason: string
}): DashboardPlan {
  return {
    slug: entry.slug,
    title: entry.title,
    status: entry.status,
    progress: "—",
    outcome: "—",
    scope: "",
    tasks: [],
    files: [],
    staged: true,
    invalidRecord: true,
    checkpointError: entry.reason,
    execution: "failed",
  }
}

function invalidPlanningRecordPlan({ file, cause }: InvalidPlanningRecord): DashboardPlan {
  return invalidRecordPlan({
    slug: `${PLANNING_BRANCH_PREFIX}${basename(file, PLANNING_RECORD_EXTENSION)}`,
    title: `Invalid planning record ${file}`,
    status: "Invalid planning record",
    reason: `invalid planning record: ${file}: ${cause}`,
  })
}

function unreadableDirectoryPlan(directory: UnreadableDirectory, error: unknown): DashboardPlan {
  return invalidRecordPlan({
    slug: directory.slug,
    title: directory.title,
    status: directory.status,
    reason: `${directory.label} unreadable: ${plainFailureCause(error)}`,
  })
}

/**
 * List plan directory slugs. Only a missing directory reads as empty; any other
 * listing failure becomes one visible entry, so the other readable sources still
 * load and the dashboard never claims "no plans" over a hidden cause.
 */
async function listPlanDirectories(
  dir: string,
  unreadable: UnreadableDirectory,
): Promise<{ slugs: string[]; invalid: DashboardPlan[] }> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return {
      slugs: entries
        .filter((entry) => entry.isDirectory() && planDirectoryPattern.test(entry.name))
        .map((entry) => entry.name),
      invalid: [],
    }
  } catch (error) {
    let choice15: DashboardPlan[]
    if (isMissingFileError(error)) {
      choice15 = []
    } else {
      choice15 = [unreadableDirectoryPlan(unreadable, error)]
    }
    return {
      slugs: [],
      invalid: choice15,
    }
  }
}

/** Load published plans, pending branch batches, and legacy drafts without authoring validation. */
async function loadDashboardPlans(root: string): Promise<DashboardPlan[]> {
  const [published, staged, planning] = await Promise.all([
    listPlanDirectories(plansDirPath(root), UNREADABLE_PUBLISHED_PLANS),
    listPlanDirectories(draftsDir(root), UNREADABLE_LEGACY_DRAFTS),
    readPendingPlanningRecords(root),
  ])
  const plans = await Promise.all([
    ...published.slugs.map((slug) => readPlan(root, slug, false)),
    ...staged.slugs.map((slug) => readPlan(root, slug, true)),
    ...planning.batches.flatMap((batch) =>
      batch.plans.map((plan) => readPlan(root, plan.slug, true, batch)),
    ),
  ])
  return [...plans, ...published.invalid, ...staged.invalid, ...planning.invalid].sort(
    (left, right) =>
      compareCodeUnits(right.slug, left.slug) || Number(left.staged) - Number(right.staged),
  )
}

const snapshots = new WeakMap<readonly DashboardPlan[], string>()

function snapshot(plans: readonly DashboardPlan[]): string {
  let value = snapshots.get(plans)
  if (value === undefined) {
    value = JSON.stringify(plans)
    snapshots.set(plans, value)
  }
  return value
}

/** Structural equality for polled snapshots, so an unchanged poll does not rebuild every view. */
function sameDashboardPlans(
  left: readonly DashboardPlan[],
  right: readonly DashboardPlan[],
): boolean {
  return left === right || snapshot(left) === snapshot(right)
}

/** A stop marker is useful while a run is live or its lock owner cannot be verified. */
function canRequestStop(plan: DashboardPlan | undefined): boolean {
  return (
    plan?.execution === "running" ||
    plan?.execution === "repairing" ||
    plan?.execution === "lock unverified"
  )
}

/** Why `plan` cannot be run from the dashboard, or undefined when a run may be requested. */
function runRefusal(plan: DashboardPlan): { title?: string; message: string } | undefined {
  if (plan.staged) {
    return { title: "Proposal not runnable", message: proposalRefusal(plan) }
  }
  if (plan.execution === "lock unverified") {
    return {
      title: "Run lock unverified",
      message: `${plan.slug} cannot start: ${truncateReason(plan.lockError ?? "lock owner could not be verified")}`,
    }
  }
  if (plan.execution === "stop requested") {
    return { message: `${plan.slug} is stopping; wait for the stop to finish.` }
  }
  if (executionMayBeLive(plan.execution)) {
    return { message: `${plan.slug} is already running.` }
  }
  if (plan.execution === "complete") {
    return { title: "Nothing to run", message: `${plan.slug} has already landed.` }
  }
  return undefined
}

/** Name the exact approval command for a proposal, or why an invalid record cannot run. */
function proposalRefusal(plan: DashboardPlan): string {
  if (plan.planningBranch) {
    return `Pending approval: run /${APPROVE_COMMAND_NAME} ${plan.planningBranch}`
  }
  if (plan.checkpointError) {
    return `Not runnable: ${truncateReason(plan.checkpointError)}`
  }
  return `Legacy draft pending approval: run /${APPROVE_COMMAND_NAME} ${LEGACY_APPROVAL_PREFIX}${plan.slug}`
}

/**
 * How long a sent run request stays deduplicated while the dashboard cannot
 * yet observe it: the queued `/makina-implement` must still reach a model turn
 * that calls `makina_implement` and takes the run lock. Two minutes covers a
 * queued turn behind an active one without blocking a genuine retry for long.
 */
const RUN_ADMISSION_GRACE_MS = 120_000

export type { DashboardPlan, DashboardTask, RunState, TaskCompletionCounts }

export {
  canRequestStop,
  checkoutRoot,
  executionMayBeLive,
  isTaskPacketPath,
  LIVE_RUN_STATES,
  loadDashboardPlans,
  observeRunState,
  REASON_RUN_STATES,
  RUN_ADMISSION_GRACE_MS,
  RUN_STATE_LABELS,
  readPlanTasks,
  runElapsedMs,
  runReason,
  runRefusal,
  runTokens,
  sameDashboardPlans,
  taskCompletionCounts,
  taskElapsedMs,
}
