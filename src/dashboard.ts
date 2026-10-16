import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { parse as parseYaml } from "yaml"
import { loadCheckpoint, runLockIsLive, slugDir } from "./checkpoint.ts"
import { collectDraftFiles, draftsDir } from "./drafts.ts"
import {
  frontmatterHeaderPattern,
  markdownExtensionPattern,
  planDirectoryPattern,
  planTitlePattern,
  trailingPeriodPattern,
} from "./patterns.ts"
import { normalizeTaskStatus } from "./plan.ts"
import { listPlanningRecords } from "./planningBranch.ts"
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
}

/** Markdown document body paired with its plan-relative path for dashboard selection. */
export interface DashboardFile {
  path: string
  content: string
}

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
  /** Invalid runtime state is isolated to this plan rather than hiding every plan. */
  checkpointError?: string
  /** Runtime label inferred from locks and checkpoints, independent of document status text. */
  execution:
    | "running"
    | "stop requested"
    | "stopped"
    | "failed"
    | "complete"
    | "not started"
    | "interrupted"
}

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

async function readTask(
  path: string,
  file: string,
  checkpoint?: Checkpoint,
): Promise<DashboardTask> {
  const text = await readFile(path, "utf8").catch(() => "")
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
    typeof frontmatter.id === "string" ? frontmatter.id : file.replace(markdownExtensionPattern, "")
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
  }
}

/** Treat a running invoking session as live when its lock exists; otherwise probe the lock owner. */
export async function lockIsLive(
  root: string,
  slug: string,
  checkpoint: Checkpoint | undefined,
  sessionIsRunning?: (sessionId: string) => boolean,
): Promise<boolean> {
  const path = join(slugDir(root, slug), "run.lock")
  try {
    await stat(path)
    if (checkpoint?.invokingSessionID && sessionIsRunning?.(checkpoint.invokingSessionID)) {
      return true
    }
    return await runLockIsLive(root, slug)
  } catch {
    return false
  }
}

async function readPlan(
  root: string,
  slug: string,
  staged: boolean,
  options: {
    sessionIsRunning?: (sessionId: string) => boolean
    source?: { directory: string; branch: string }
  },
): Promise<DashboardPlan> {
  const { source, sessionIsRunning } = options
  const dir = source
    ? join(source.directory, "docs", "plans", slug)
    : join(staged ? draftsDir(root) : join(root, "docs", "plans"), slug)
  const statusText = await readFile(join(dir, "STATUS.md"), "utf8").catch(() => "")
  const scope = await readFile(join(dir, "PLAN.md"), "utf8").catch(() => "")
  const heading = statusText.match(planTitlePattern)
  let checkpointError: string | undefined
  const checkpoint = staged
    ? undefined
    : await loadCheckpoint(root, slug).catch((error: unknown): undefined => {
        checkpointError = String(error)
      })
  const [tasks, files] = await Promise.all([readPlanTasks(dir, checkpoint), readPlanFiles(dir)])
  const live = !staged && (await lockIsLive(root, slug, checkpoint, sessionIsRunning))
  const execution = checkpointError
    ? "failed"
    : await planExecutionState({ root, slug, staged, checkpoint, live })
  return {
    slug,
    title: heading?.[1]?.trim() || slug,
    status: staged ? "Draft — staged" : statusField(statusText, "Status"),
    progress: checkpoint
      ? `${tasks.filter((task) => task.status === "done").length}/${tasks.length} tasks`
      : statusField(statusText, "Progress"),
    outcome: statusField(statusText, "Outcome"),
    scope,
    tasks,
    files,
    staged,
    ...(source ? { planningBranch: source.branch } : {}),
    checkpoint,
    ...(checkpointError ? { checkpointError } : {}),
    execution,
  }
}

async function planExecutionState(options: {
  root: string
  slug: string
  staged: boolean
  checkpoint: Checkpoint | undefined
  live: boolean
}): Promise<DashboardPlan["execution"]> {
  const { root, slug, staged, checkpoint, live } = options
  if (staged) {
    return "not started"
  }
  if (live) {
    return checkpoint?.phase === "stopping" || (await stopPending(root, slug))
      ? "stop requested"
      : "running"
  }
  if (checkpoint?.phase === "landed") {
    return "complete"
  }
  if (checkpoint?.phase === "failed") {
    return "failed"
  }
  if (checkpoint?.phase === "stopped") {
    return "stopped"
  }
  return checkpoint ? "interrupted" : "not started"
}

function stopPending(root: string, slug: string): Promise<boolean> {
  return stat(join(slugDir(root, slug), "stop.requested")).then(
    () => true,
    () => false,
  )
}

function statusField(statusText: string, name: string): string {
  const match = statusText.match(new RegExp(`^- \\*\\*${name}:\\*\\*\\s*(.+)$`, "mu"))
  return match?.[1]?.trim().replace(trailingPeriodPattern, "") ?? "—"
}

async function readPlanTasks(
  dir: string,
  checkpoint: Checkpoint | undefined,
): Promise<DashboardTask[]> {
  const tasksDir = join(dir, "tasks")
  const taskFiles = await readdir(tasksDir).catch(() => [] as string[])
  return Promise.all(
    taskFiles
      .filter((file) => file.endsWith(".md"))
      .sort((left, right) => left.localeCompare(right))
      .map((file) => readTask(join(tasksDir, file), file, checkpoint)),
  )
}

async function readPlanFiles(dir: string): Promise<DashboardFile[]> {
  const paths = (await collectDraftFiles(dir).catch(() => [])).filter((file) =>
    file.toLowerCase().endsWith(".md"),
  )
  return Promise.all(
    paths.map(async (path) => ({
      path,
      content: await readFile(join(dir, path), "utf8").catch(() => ""),
    })),
  )
}

/** Load published plans, pending branch batches, and legacy drafts without authoring validation. */
export async function loadDashboardPlans(
  root: string,
  sessionIsRunning?: (sessionId: string) => boolean,
): Promise<DashboardPlan[]> {
  const plansRoot = join(root, "docs", "plans")
  const published = await readdir(plansRoot, { withFileTypes: true })
    .then((entries) =>
      entries
        .filter((entry) => entry.isDirectory() && planDirectoryPattern.test(entry.name))
        .map((entry) => entry.name),
    )
    .catch(() => [] as string[])
  const staged = await readdir(draftsDir(root))
    .then((entries) => entries.filter((entry) => planDirectoryPattern.test(entry)))
    .catch(() => [] as string[])
  const batches = await listPlanningRecords(root)
  const plans = await Promise.all([
    ...published.map((slug) => readPlan(root, slug, false, { sessionIsRunning })),
    ...staged.map((slug) => readPlan(root, slug, true, { sessionIsRunning })),
    ...batches
      .filter((batch) => !batch.approvedOid)
      .flatMap((batch) =>
        batch.plans.map((plan) =>
          readPlan(root, plan.slug, true, { sessionIsRunning, source: batch }),
        ),
      ),
  ])
  return plans.sort(
    (left, right) =>
      right.slug.localeCompare(left.slug) || Number(left.staged) - Number(right.staged),
  )
}
