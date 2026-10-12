import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { branchExists, gitOk, statusClean } from "./git.ts"
import { normalizePlanStatus, normalizeTaskStatus } from "./plan.ts"
import {
  assessPlanCompletion,
  readPlanStatusMarker,
  recordRollupRow,
  ROLLUP_COMPLETE,
  writeStatusMarker,
} from "./status.ts"
import type { PlanStatus, TaskKind, TaskStatus } from "./types.ts"

/**
 * `/makina-repair`: audit every published plan's status records against the
 * task packets it carries and rewrite the records that are stale. Task
 * statuses are host-owned (the factory writes them), so the plan's own
 * `STATUS.md`, `PLAN.md` and its `docs/plans/STATUS.md` roll-up row are the
 * records that drift — this pass re-derives them from the tasks on disk.
 */

export interface PlanTaskStatus {
  id: string
  status: TaskStatus | "unknown"
  kind: TaskKind
  gated: boolean
  merged_as: string
}

export interface PlanAssessment {
  slug: string
  number: string
  /** Plan-level status recorded in PLAN.md frontmatter. */
  planStatus: PlanStatus
  /** Plan-level status recorded in STATUS.md (frontmatter or `**Status:**` bullet). */
  statusMarker?: PlanStatus
  /** Plan-level status recorded in the docs/plans/STATUS.md roll-up row. */
  rollup?: PlanStatus
  tasks: PlanTaskStatus[]
  /** Non-gated tasks that must all be done for the plan to be complete. */
  runnable: number
  done: number
  /** True when every runnable task is done and carried a merged_as OID. */
  allTasksDone: boolean
  /** True when both records already agree on the status the tasks imply. */
  aligned: boolean
}

export interface PlanRepair {
  slug: string
  /** Human-readable account of what was written. */
  changes: string[]
}

export interface RepairReport {
  /** Plans whose records matched the tasks; nothing was written for them. */
  healthy: string[]
  /** Plans whose records imply a repair, with a human-readable account. */
  repaired: PlanRepair[]
  /** Contradictions the repair refuses to guess at, reported for a human. */
  flagged: string[]
  /** Branch the repair committed to, when it committed. */
  branch?: string
  /** Commit OID of the repair commit, when it committed. */
  commit?: string
}

/** Read one task packet's host-owned frontmatter fields. */
async function readTaskKind(path: string): Promise<PlanTaskStatus | undefined> {
  const text = await readFile(path, "utf8").catch(() => "")
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) return undefined
  const field = (name: string): string | undefined => {
    const found = new RegExp(`^${name}:\\s*(.+)$`, "m").exec(match[1])
    return found?.[1]?.trim().replace(/^["']|["']$/g, "")
  }
  const id = field("id")
  if (!id) return undefined
  return {
    id,
    status: normalizeTaskStatus(field("status")) ?? "unknown",
    kind: field("kind") === "chore" ? "chore" : "task",
    gated: field("gated") === "true",
    merged_as: field("merged_as") ?? "",
  }
}

/** Audit a single published plan directory. Never writes. */
export async function assessPlan(root: string, slug: string): Promise<PlanAssessment | undefined> {
  const dir = join(root, "docs", "plans", slug)
  const entries = await readdir(dir).catch(() => undefined)
  if (!entries) return undefined

  let planStatus: PlanStatus = "todo"
  if (entries.includes("PLAN.md")) {
    const text = await readFile(join(dir, "PLAN.md"), "utf8")
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
    if (match) {
      const found = /^status:\s*(.+)$/m.exec(match[1])
      planStatus = (found && normalizePlanStatus(found[1].trim())) || "todo"
    }
  }

  const taskFiles = entries.includes("tasks")
    ? (await readdir(join(dir, "tasks")).catch(() => [] as string[])).filter((name) => /^\d{4}-.*\.md$/.test(name)).sort()
    : []
  const tasks: PlanTaskStatus[] = []
  for (const name of taskFiles) {
    const task = await readTaskKind(join(dir, "tasks", name))
    if (task) tasks.push(task)
  }

  const runnable = tasks.filter((task) => !task.gated)
  const done = runnable.filter((task) => task.status === "done" && task.merged_as.trim() !== "").length
  const allTasksDone = runnable.length > 0 && done === runnable.length
  const statusMarker = await readPlanStatusMarker(dir)
  const assessment = await assessPlanCompletion(root, slug)

  return {
    slug,
    number: slug.split("-")[0],
    planStatus,
    statusMarker,
    rollup: assessment.rollup,
    tasks,
    runnable: runnable.length,
    done,
    allTasksDone,
    aligned: allTasksDone
      ? planStatus === "completed" && statusMarker === "completed" && assessment.rollup === "completed"
      : statusMarker !== "completed" && assessment.rollup !== "completed",
  }
}

/** Every published plan slug under docs/plans/ that carries a tasks/ directory. */
export async function publishedPlans(root: string): Promise<string[]> {
  const entries = await readdir(join(root, "docs", "plans"), { withFileTypes: true }).catch(() => [])
  return entries
    .filter((entry) => entry.isDirectory() && /^\d{4}-/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
}

/**
 * Audit every published plan and return the repairs its task packets imply,
 * without writing anything. A plan is complete when every non-gated task is
 * done and carried a merged_as OID; its two status records must then both say
 * completed. A plan whose records say complete while runnable tasks remain is
 * flagged for a human, never guessed at.
 *
 * Callers run this against a clean tree, then apply with `applyPlanRepairs`.
 */
export async function scanPlanRepairs(root: string): Promise<RepairReport> {
  const slugs = await publishedPlans(root)
  const healthy: string[] = []
  const repaired: PlanRepair[] = []
  const flagged: string[] = []

  for (const slug of slugs) {
    const assessment = await assessPlan(root, slug)
    if (!assessment) continue

    const incompleteTasks = assessment.runnable - assessment.done
    if (assessment.planStatus === "completed" || assessment.statusMarker === "completed" || assessment.rollup === "completed") {
      if (!assessment.allTasksDone) {
        flagged.push(`${slug}: recorded as completed but ${incompleteTasks} runnable task(s) are not done — left untouched for a human`)
        continue
      }
    }
    if (assessment.aligned) {
      healthy.push(slug)
      continue
    }
    if (!assessment.allTasksDone) {
      if (assessment.statusMarker === "completed" || assessment.rollup === "completed") {
        flagged.push(`${slug}: task records and status records disagree — left untouched for a human`)
      } else {
        healthy.push(slug)
      }
      continue
    }

    const changes: string[] = []
    if (assessment.planStatus !== "completed") changes.push(`PLAN.md status: ${assessment.planStatus} → completed`)
    if (assessment.statusMarker !== "completed") changes.push(`STATUS.md status: ${assessment.statusMarker ?? "none"} → completed`)
    if (assessment.rollup !== "completed") changes.push(`roll-up row: ${assessment.rollup ?? "absent"} → complete (${assessment.done}/${assessment.runnable})`)
    repaired.push({ slug, changes })
  }

  return { healthy, repaired, flagged }
}

/** A fresh `repair/<date>` branch name, suffixed when the day's branch exists. */
async function freshRepairBranch(root: string): Promise<string> {
  const base = `repair/${new Date().toISOString().slice(0, 10)}`
  let branch = base
  for (let i = 2; await branchExists(root, branch); i++) branch = `${base}-${i}`
  return branch
}

/**
 * Write the repairs a scan found and commit them — on the current branch
 * (`direct`) or on a fresh `repair/<date>` branch (`branch`). The working tree
 * must be clean first. Returns the report with the branch and commit OID, or
 * the refusal appended to `flagged`.
 */
export async function applyPlanRepairs(
  root: string,
  scan: RepairReport,
  log: (message: string) => void,
  mode: "direct" | "branch",
): Promise<RepairReport> {
  const report: RepairReport = { healthy: scan.healthy, repaired: [...scan.repaired], flagged: [...scan.flagged] }
  if (report.repaired.length === 0) return report
  if (!(await statusClean(root))) {
    report.flagged.push("working tree is not clean — commit or stash before /makina-repair writes")
    return report
  }

  const touched = new Set<string>(["docs/plans/STATUS.md"])
  for (const repair of report.repaired) {
    const dir = join(root, "docs", "plans", repair.slug)
    await writeStatusMarker(join(dir, "PLAN.md"), "completed")
    await writeStatusMarker(join(dir, "STATUS.md"), "completed")
    touched.add(`docs/plans/${repair.slug}/PLAN.md`)
    touched.add(`docs/plans/${repair.slug}/STATUS.md`)
    const assessment = await assessPlan(root, repair.slug)
    await recordRollupRow(root, repair.slug, ROLLUP_COMPLETE, `${assessment?.done ?? 0}/${assessment?.runnable ?? 0}`)
  }

  // The board is only touched when it exists; dropping it from the add list
  // when it does not keeps `git add` from failing on an untracked path.
  const present = new Set<string>()
  for (const path of touched) {
    const found = await readFile(join(root, path)).then(() => true, () => false)
    if (found) present.add(path)
  }

  if (mode === "branch") {
    const branch = await freshRepairBranch(root)
    await gitOk(root, ["checkout", "-b", branch])
    report.branch = branch
  }
  await gitOk(root, ["add", "--", ...present])
  await gitOk(root, ["commit", "-m", `chore: repair plan status records\n\nPlans: ${report.repaired.map((r) => r.slug).join(", ")}`])
  report.commit = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
  log(`repair: committed ${report.repaired.length} plan(s)${report.branch ? ` on new branch ${report.branch}` : " on the current branch"} as ${report.commit.slice(0, 10)}`)
  return report
}
