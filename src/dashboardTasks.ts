import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { compareCodeUnits } from "./compare.ts"
import { readPlanFiles } from "./dashboardFiles.ts"
import { taskElapsedMs } from "./dashboardRun.ts"
import type { DashboardFile, DashboardTask } from "./dashboardTypes.ts"
import { markdownFileCandidatePattern } from "./patterns.ts"
import { readFrontmatter } from "./planFrontmatter.ts"
import { TASK_PACKETS_DIRECTORY } from "./planPaths.ts"
import { normalizeTaskStatus } from "./planStatus.ts"
import { totalTokens } from "./tokenUsage.ts"
import type { TaskStatus } from "./types.ts"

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

const SETTLED_STAGES: ReadonlySet<TaskCheckpoint["stage"]> = new Set(["done", "failed"])

/** What a plan's run adds to its packets: the saved checkpoint, the clock to time them to, and whether its task pool is working. */
interface PacketRun {
  checkpoint: Checkpoint | undefined
  end: number
  poolRunning: boolean
}

/** Tolerant display record of one packet; unlike the strict plan loader it never throws. */
function displayTask(file: string, text: string, run?: PacketRun): DashboardTask {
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
  const taskRecord = run?.checkpoint?.tasks[id]
  const runStage = taskRecord?.stage
  let elapsedMs: number | undefined
  if (taskRecord && run) {
    elapsedMs = taskElapsedMs(taskRecord, run.end)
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
    status: displayedStatus(publishedStatus, runStage, run?.poolRunning === true),
    ...(runStage && { stage: runStage }),
    ...(elapsedMs !== undefined && { elapsedMs }),
    ...(taskRecord?.tokens && totalTokens(taskRecord.tokens) > 0 && { tokens: taskRecord.tokens }),
    dependsOn: dependencyNames(frontmatter.depends_on),
    ...(typeof frontmatter.workstream === "string" && { workstream: frontmatter.workstream }),
    ...(frontmatter.gated === true && { gated: true as const }),
  }
}

/**
 * The status a packet shows: its published status, unless the run's stage owns it. A settled
 * stage always does; an in-flight one only while the run's task pool is working, since a saved
 * stage of a stopped run, a repair or a start still being admitted has no role on it.
 */
function displayedStatus(
  published: DashboardTask["status"],
  runStage: Checkpoint["tasks"][string]["stage"] | undefined,
  poolRunning: boolean,
): DashboardTask["status"] {
  if (published === "done" || !runStage) {
    return published
  }
  if (!(poolRunning || SETTLED_STAGES.has(runStage))) {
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
function packetTasks(files: readonly DashboardFile[], run?: PacketRun): DashboardTask[] {
  return files
    .flatMap((document) => {
      const file = taskPacketFile(document.path)
      if (file === undefined) {
        return []
      }
      return [{ file, content: document.content }]
    })
    .toSorted((left, right) => compareCodeUnits(left.file, right.file))
    .map(({ file, content }) => displayTask(file, content, run))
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

export { isTaskPacketPath, packetTasks, readPlanTasks }
