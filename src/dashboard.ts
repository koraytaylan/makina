import { readFile, readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { parse as parseYaml } from "yaml"
import { collectDraftFiles, draftsDir } from "./drafts.ts"
import { loadCheckpoint, slugDir } from "./checkpoint.ts"
import type { Checkpoint, TaskStatus } from "./types.ts"

export interface DashboardTask {
  id: string
  title: string
  status: TaskStatus | "unknown"
  stage?: string
}

export interface DashboardFile {
  path: string
  content: string
}

export interface DashboardPlan {
  slug: string
  title: string
  status: string
  progress: string
  outcome: string
  scope: string
  tasks: DashboardTask[]
  files: DashboardFile[]
  staged: boolean
  checkpoint?: Checkpoint
  execution: "running" | "stop requested" | "stopped" | "failed" | "complete" | "not started" | "interrupted"
}

const STOP_STALE_MS = 30 * 60 * 1000

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
}

function taskStatus(value: unknown): TaskStatus | "unknown" {
  return value === "todo" || value === "in_progress" || value === "in_review" || value === "done" || value === "failed"
    ? value
    : "unknown"
}

async function readTask(path: string, file: string, checkpoint?: Checkpoint): Promise<DashboardTask> {
  const text = await readFile(path, "utf8").catch(() => "")
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  let frontmatter: Record<string, unknown> = {}
  if (match) {
    try {
      frontmatter = record(parseYaml(match[1]))
    } catch {
      // Keep malformed/historical packets visible in the dashboard.
    }
  }
  const id = typeof frontmatter.id === "string" ? frontmatter.id : file.replace(/\.md$/, "")
  const runStage = checkpoint?.tasks[id]?.stage
  return {
    id,
    title: typeof frontmatter.title === "string" ? frontmatter.title : file,
    status: taskStatus(frontmatter.status),
    ...(runStage ? { stage: runStage } : {}),
  }
}

async function lockIsLive(root: string, slug: string, checkpoint: Checkpoint | undefined, sessionIsRunning?: (sessionID: string) => boolean): Promise<boolean> {
  const path = join(slugDir(root, slug), "run.lock")
  try {
    const info = await stat(path)
    if (checkpoint?.invokingSessionID && sessionIsRunning?.(checkpoint.invokingSessionID)) return true
    return Date.now() - info.mtimeMs < STOP_STALE_MS
  } catch {
    return false
  }
}

async function readPlan(root: string, slug: string, staged: boolean, sessionIsRunning?: (sessionID: string) => boolean): Promise<DashboardPlan> {
  const dir = join(staged ? draftsDir(root) : join(root, "docs", "plans"), slug)
  const statusText = await readFile(join(dir, "STATUS.md"), "utf8").catch(() => "")
  const scope = await readFile(join(dir, "SCOPE.md"), "utf8").catch(() => "")
  const heading = statusText.match(/^# Plan \d{4} — (.*?)(?: — [^\n]*)?$/m)
  const field = (name: string): string => {
    const match = statusText.match(new RegExp(`^- \\*\\*${name}:\\*\\*\\s*(.+)$`, "m"))
    return match?.[1]?.trim().replace(/\.$/, "") ?? "—"
  }
  const checkpoint = staged ? undefined : await loadCheckpoint(root, slug)
  const tasksDir = join(dir, "tasks")
  const taskFiles = await readdir(tasksDir).catch(() => [] as string[])
  const tasks = await Promise.all(
    taskFiles.filter((file) => file.endsWith(".md")).sort().map((file) => readTask(join(tasksDir, file), file, checkpoint)),
  )
  const files = await Promise.all(
    (await collectDraftFiles(dir).catch(() => []))
      .filter((file) => file.toLowerCase().endsWith(".md"))
      .map(async (file) => ({ path: file, content: await readFile(join(dir, file), "utf8").catch(() => "") })),
  )
  const live = !staged && await lockIsLive(root, slug, checkpoint, sessionIsRunning)
  const stopPending = !staged && await stat(join(slugDir(root, slug), "stop.requested")).then(() => true, () => false)
  let execution: DashboardPlan["execution"] = staged ? "not started" : checkpoint?.phase === "landed" ? "complete" : checkpoint?.phase === "failed" ? "failed" : checkpoint?.phase === "stopped" ? "stopped" : checkpoint ? "interrupted" : "not started"
  if (live) execution = stopPending ? "stop requested" : "running"
  return {
    slug,
    title: heading?.[1]?.trim() || slug,
    status: staged ? "Draft — staged" : field("Status"),
    progress: field("Progress"),
    outcome: field("Outcome"),
    scope,
    tasks,
    files,
    staged,
    checkpoint,
    execution,
  }
}

/** Load published plans and staged proposals without requiring every historical plan to validate. */
export async function loadDashboardPlans(
  root: string,
  sessionIsRunning?: (sessionID: string) => boolean,
): Promise<DashboardPlan[]> {
  const plansRoot = join(root, "docs", "plans")
  const published = await readdir(plansRoot, { withFileTypes: true })
    .then((entries) => entries.filter((entry) => entry.isDirectory() && /^\d{4}-/.test(entry.name)).map((entry) => entry.name))
    .catch(() => [] as string[])
  const staged = await readdir(draftsDir(root))
    .then((entries) => entries.filter((entry) => /^\d{4}-/.test(entry)))
    .catch(() => [] as string[])
  const plans = await Promise.all([
    ...published.map((slug) => readPlan(root, slug, false, sessionIsRunning)),
    ...staged.map((slug) => readPlan(root, slug, true, sessionIsRunning)),
  ])
  return plans.sort((left, right) => right.slug.localeCompare(left.slug) || Number(left.staged) - Number(right.staged))
}
