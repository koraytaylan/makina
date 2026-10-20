import { readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { parse as parseYaml } from "yaml"
import { factoryDir, loadCheckpoint, runLockIsLive, stopRequested } from "./checkpoint.ts"
import { collectDraftFiles, draftsDir } from "./drafts.ts"
import { errorMessage } from "./errorMessage.ts"
import { branchExists } from "./git.ts"
import {
  frontmatterHeaderPattern,
  planDirectoryPattern,
  planTitlePattern,
  trailingPeriodPattern,
} from "./patterns.ts"
import { normalizeTaskStatus } from "./plan.ts"
import { planningDirectory } from "./planningBranch.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { planDirPath, plansDirPath } from "./planPaths.ts"
import { tuiRepositoryRoot } from "./tuiCommand.ts"
import type { Checkpoint, TaskCheckpoint, TaskStatus } from "./types.ts"

/** Tolerant task display record; unknown status keeps malformed or historical packets visible. */
export interface DashboardTask {
  /** Exact plan-relative packet path, including for duplicate or malformed IDs. */
  filePath?: string
  id: string
  title: string
  status: TaskStatus | "unknown"
  stage?: string
  /** Raw string dependency entries in source order; missing or non-array metadata becomes []. */
  dependsOn: string[]
  /** Present only for string metadata, preserved verbatim including empty or whitespace values. */
  workstream?: string
  /** Present (true) only for legacy gated packets, which the factory never runs or counts. */
  gated?: boolean
}

/** Markdown document body paired with its plan-relative path for dashboard selection. */
export interface DashboardFile {
  path: string
  content: string
}

/**
 * Host run state shared by the dashboard and the footer, derived from lock
 * liveness, the checkpoint phase and the cooperative stop marker. `unverified`
 * means a run lock exists whose owner cannot be determined; like the host's
 * lock acquisition, displays treat it as possibly live (fail closed).
 */
export type RunState =
  | "running"
  | "integrating"
  | "stopping"
  | "stopped"
  | "failed"
  | "landed"
  | "interrupted"
  | "unverified"

/** User-facing run vocabulary; every TUI surface renders a run state through this one table. */
export const RUN_STATE_LABELS = {
  running: "running",
  integrating: "running",
  stopping: "stop requested",
  stopped: "stopped",
  failed: "failed",
  landed: "complete",
  interrupted: "interrupted",
  unverified: "lock unverified",
} as const satisfies Record<RunState, string>

/** Display label of a run state, or "not started" when no run has been observed. */
export type RunStateLabel = (typeof RUN_STATE_LABELS)[RunState] | "not started"

/** Display snapshot combining plan documents, optional checkpoint state, and observed liveness. */
export interface DashboardPlan {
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
  checkpoint?: Checkpoint
  /** Unreadable host state (checkpoint or planning record), isolated to this entry. */
  checkpointError?: string
  /** Why the run lock's owner could not be verified, when execution is "lock unverified". */
  lockError?: string
  /** Runtime label inferred from locks and checkpoints, independent of document status text. */
  execution: RunStateLabel
}

/** Completion counts for non-gated tasks, combining packet status with checkpoint state. */
export interface TaskProgress {
  completed: number
  total: number
}

/** Run state plus the reason a present lock could not be verified, if any. */
export interface ObservedRunState {
  state: RunState
  lockError?: string
}

const MARKDOWN_FILE_PATTERN = /\.md$/iu
const TASK_PACKET_PATTERN = /^tasks\/(?<file>[^/]+\.md)$/iu
const PLANNING_RECORD_SUFFIX = ".json"
const PLANNING_DIRECTORY_LABEL = "planning records"

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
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

function parseTask(file: string, text: string, checkpoint?: Checkpoint): DashboardTask {
  const match = frontmatterHeaderPattern.exec(text)
  let frontmatter: Record<string, unknown> = {}
  if (match) {
    try {
      frontmatter = record(parseYaml(match[1]))
    } catch {
      // Keep malformed/historical packets visible in the dashboard.
    }
  }
  const id =
    typeof frontmatter.id === "string" ? frontmatter.id : file.replace(MARKDOWN_FILE_PATTERN, "")
  const runStage = checkpoint?.tasks[id]?.stage
  const publishedStatus = taskStatus(frontmatter.status)
  return {
    id,
    filePath: `tasks/${file}`,
    title: typeof frontmatter.title === "string" ? frontmatter.title : file,
    status: publishedStatus === "done" || !runStage ? publishedStatus : stageStatus[runStage],
    ...(runStage ? { stage: runStage } : {}),
    dependsOn: Array.isArray(frontmatter.depends_on)
      ? frontmatter.depends_on.filter((entry) => typeof entry === "string")
      : [],
    ...(typeof frontmatter.workstream === "string" ? { workstream: frontmatter.workstream } : {}),
    ...(frontmatter.gated === true ? { gated: true } : {}),
  }
}

/** Parse direct `tasks/*.md` packets (any extension case) in filename order. */
function packetTasks(
  packets: { file: string; content: string }[],
  checkpoint?: Checkpoint,
): DashboardTask[] {
  return packets
    .toSorted((left, right) => left.file.localeCompare(right.file))
    .map(({ file, content }) => parseTask(file, content, checkpoint))
}

/**
 * Read a plan's task packets tolerantly for display: only frontmatter is parsed,
 * and malformed packets stay visible instead of failing the whole plan.
 */
export async function readPlanTasks(planDir: string): Promise<DashboardTask[]> {
  const tasksDir = join(planDir, "tasks")
  const entries = await readdir(tasksDir, { withFileTypes: true }).catch(() => [])
  const packets = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && MARKDOWN_FILE_PATTERN.test(entry.name))
      .map(async (entry) => ({
        file: entry.name,
        content: await readFile(join(tasksDir, entry.name), "utf8").catch(() => ""),
      })),
  )
  return packetTasks(packets)
}

/** Count runnable tasks complete, including landed work from an earlier run. */
export function taskProgress(
  tasks: readonly { id: string; gated?: boolean; status?: string }[],
  checkpointTasks: Record<string, { stage: string } | undefined>,
): TaskProgress {
  const runnable = tasks.filter((task) => !task.gated)
  return {
    completed: runnable.filter(
      (task) => task.status === "done" || checkpointTasks[task.id]?.stage === "done",
    ).length,
    total: runnable.length,
  }
}

/**
 * Probe the host run lock and derive the shared run state. A lock whose owner
 * cannot be determined is reported as `unverified` with its cause rather than
 * silently mapped to a dead run; the invoking chat's activity is never evidence.
 */
export async function observeRunState(
  root: string,
  slug: string,
  checkpoint: Checkpoint | undefined,
): Promise<ObservedRunState> {
  let live: boolean
  try {
    live = await runLockIsLive(root, slug)
  } catch (error) {
    return { state: "unverified", lockError: errorMessage(error) }
  }
  if (live) {
    if (checkpoint?.phase === "stopping" || (await stopRequested(root, slug))) {
      return { state: "stopping" }
    }
    return { state: checkpoint?.phase === "integrating" ? "integrating" : "running" }
  }
  const phase = checkpoint?.phase
  if (phase === "stopped" || phase === "failed" || phase === "landed") {
    return { state: phase }
  }
  return { state: "interrupted" }
}

/** True when a run may still be active, so starting another is refused and stop stays available. */
export function executionMayBeLive(execution: RunStateLabel): boolean {
  return (
    execution === "running" || execution === "stop requested" || execution === "lock unverified"
  )
}

/** Resolve a TUI location to the checkout root that owns `.makina` state; other paths are kept. */
export async function checkoutRoot(directory: string): Promise<string> {
  return (await tuiRepositoryRoot(directory)) ?? directory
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

async function readPlan(
  root: string,
  slug: string,
  staged: boolean,
  source?: { directory: string; branch: string },
): Promise<DashboardPlan> {
  const dir = source
    ? planDirPath(source.directory, slug)
    : join(staged ? draftsDir(root) : plansDirPath(root), slug)
  let checkpointError: string | undefined
  const [checkpoint, files] = await Promise.all([
    staged
      ? undefined
      : loadCheckpoint(root, slug).catch((error: unknown): undefined => {
          checkpointError = errorMessage(error)
        }),
    readPlanFiles(dir),
  ])
  const statusText = files.find((file) => file.path === "STATUS.md")?.content ?? ""
  const heading = statusText.match(planTitlePattern)
  const packets = files.flatMap((file) => {
    const packet = TASK_PACKET_PATTERN.exec(file.path)?.groups?.file
    return packet ? [{ file: packet, content: file.content }] : []
  })
  const tasks = packetTasks(packets, checkpoint)
  const observed = staged ? undefined : await observeRunState(root, slug, checkpoint)
  return {
    slug,
    title: heading?.[1]?.trim() || slug,
    status: staged ? "Draft — staged" : statusField(statusText, "Status"),
    progress: checkpoint
      ? formatTaskProgress(taskProgress(tasks, checkpoint.tasks))
      : statusField(statusText, "Progress"),
    outcome: statusField(statusText, "Outcome"),
    scope: files.find((file) => file.path === "PLAN.md")?.content ?? "",
    tasks,
    files,
    staged,
    ...(source ? { planningBranch: source.branch } : {}),
    checkpoint,
    ...(checkpointError ? { checkpointError } : {}),
    ...(observed?.lockError ? { lockError: observed.lockError } : {}),
    execution: planExecution(observed?.state, checkpoint, checkpointError),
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
    return checkpointError ? "failed" : "not started"
  }
  return RUN_STATE_LABELS[state]
}

function formatTaskProgress(progress: TaskProgress): string {
  return `${progress.completed}/${progress.total} tasks`
}

function statusField(statusText: string, name: string): string {
  const match = statusText.match(new RegExp(`^- \\*\\*${name}:\\*\\*\\s*(.+)$`, "mu"))
  return match?.[1]?.trim().replace(trailingPeriodPattern, "") ?? "—"
}

async function readPlanFiles(dir: string): Promise<DashboardFile[]> {
  const paths = (await collectDraftFiles(dir).catch(() => [])).filter((file) =>
    MARKDOWN_FILE_PATTERN.test(file),
  )
  return Promise.all(
    paths.map(async (path) => ({
      path,
      content: await readFile(join(dir, path), "utf8").catch(() => ""),
    })),
  )
}

/** One unreadable planning record, kept visible instead of blanking the dashboard. */
interface InvalidPlanningRecord {
  file: string
  cause: string
}

/**
 * Read pending planning batches for display only. Unlike the strict planning
 * reader, each record fails in isolation, and approved records are dropped
 * before any Git probe so retained approvals cost nothing per poll.
 */
async function readPendingPlanningRecords(
  root: string,
): Promise<{ batches: PlanningRecord[]; invalid: InvalidPlanningRecord[] }> {
  const base = planningDirectory(root)
  let entries: string[]
  try {
    entries = await readdir(base)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { batches: [], invalid: [] }
    }
    return {
      batches: [],
      invalid: [{ file: PLANNING_DIRECTORY_LABEL, cause: errorMessage(error) }],
    }
  }
  const results = await Promise.all(
    entries
      .filter((entry) => entry.endsWith(PLANNING_RECORD_SUFFIX))
      .toSorted()
      .map((file) =>
        readPendingPlanningRecord(root, base, file).then(
          (batch) => ({ batch }),
          (error: unknown) => ({ invalid: { file, cause: errorMessage(error) } }),
        ),
      ),
  )
  return {
    batches: results.flatMap((result) => ("batch" in result && result.batch ? [result.batch] : [])),
    invalid: results.flatMap((result) => ("invalid" in result ? [result.invalid] : [])),
  }
}

async function readPendingPlanningRecord(
  root: string,
  base: string,
  file: string,
): Promise<PlanningRecord | undefined> {
  const name = file.slice(0, -PLANNING_RECORD_SUFFIX.length)
  const parsed = record(JSON.parse(await readFile(join(base, file), "utf8")))
  if (
    parsed.root !== root ||
    parsed.directory !== join(base, name) ||
    parsed.branch !== `plans/${name}`
  ) {
    throw new Error("record does not match its location, checkout or branch")
  }
  const plans = parsed.plans
  if (
    !(
      Array.isArray(plans) &&
      plans.every((plan) => planDirectoryPattern.test(String(record(plan).slug)))
    )
  ) {
    throw new Error("record plans are not valid plan slugs")
  }
  const batch = parsed as unknown as PlanningRecord
  if (batch.approvedOid) {
    return undefined
  }
  return (await branchExists(root, batch.branch)) ? batch : undefined
}

function invalidPlanningRecordPlan({ file, cause }: InvalidPlanningRecord): DashboardPlan {
  return {
    slug: `plans/${basename(file, PLANNING_RECORD_SUFFIX)}`,
    title: `Invalid planning record ${file}`,
    status: "Invalid planning record",
    progress: "—",
    outcome: "—",
    scope: "",
    tasks: [],
    files: [],
    staged: true,
    checkpointError: `invalid planning record: ${file}: ${cause}`,
    execution: "failed",
  }
}

function listPlanDirectories(dir: string): Promise<string[]> {
  return readdir(dir, { withFileTypes: true })
    .then((entries) =>
      entries
        .filter((entry) => entry.isDirectory() && planDirectoryPattern.test(entry.name))
        .map((entry) => entry.name),
    )
    .catch(() => [] as string[])
}

/** Load published plans, pending branch batches, and legacy drafts without authoring validation. */
export async function loadDashboardPlans(root: string): Promise<DashboardPlan[]> {
  const [published, staged, planning] = await Promise.all([
    listPlanDirectories(plansDirPath(root)),
    listPlanDirectories(draftsDir(root)),
    readPendingPlanningRecords(root),
  ])
  const plans = await Promise.all([
    ...published.map((slug) => readPlan(root, slug, false)),
    ...staged.map((slug) => readPlan(root, slug, true)),
    ...planning.batches.flatMap((batch) =>
      batch.plans.map((plan) => readPlan(root, plan.slug, true, batch)),
    ),
  ])
  return [...plans, ...planning.invalid.map(invalidPlanningRecordPlan)].sort(
    (left, right) =>
      right.slug.localeCompare(left.slug) || Number(left.staged) - Number(right.staged),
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
export function sameDashboardPlans(
  left: readonly DashboardPlan[],
  right: readonly DashboardPlan[],
): boolean {
  return left === right || snapshot(left) === snapshot(right)
}
