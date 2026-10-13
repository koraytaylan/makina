import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parse as parseYaml } from "yaml"
import { branchExists, git, gitOk, revParse, statusClean } from "./git.ts"
import {
  frontmatterHeaderPattern,
  planDirectoryPattern,
  repairStatusPattern,
  taskFilenamePattern,
} from "./patterns.ts"
import { normalizePlanStatus, normalizeTaskStatus, withFrontmatter } from "./plan.ts"
import { planRecordFiles, planRecordIntegrityIssues, repairedPlanDocument } from "./planRecord.ts"
import {
  assessPlanCompletion,
  ROLLUP_COMPLETE,
  readPlanStatusMarker,
  recordRollupRow,
  writeStatusMarker,
} from "./status.ts"
import type { Checkpoint, Plan, PlanStatus, TaskKind, TaskStatus } from "./types.ts"

/**
 * `/makina-repair`: audit every published plan's status records against the
 * task packets it carries and rewrite the records that are stale. Task
 * statuses are host-owned (the factory writes them), so the plan's own
 * `STATUS.md`, `PLAN.md` and its `docs/plans/STATUS.md` roll-up row are the
 * records that drift — this pass re-derives them from the tasks on disk.
 */

/** Host-owned task fields used for repair; malformed metadata counts as unfinished work. */
export interface PlanTaskStatus {
  id: string
  status: TaskStatus | "unknown"
  kind: TaskKind
  gated: boolean
  merged_as: string
}

/** Read-only comparison of task completion against the plan's three persisted status records. */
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
  /** Done tasks require all three records to agree; otherwise neither status board may say completed. */
  aligned: boolean
}

/** Eligible plan and human-readable status changes proposed by a scan or applied by repair. */
export interface PlanRepair {
  slug: string
  /** Human-readable account of what was written. */
  changes: string[]
}

/** Audit result, optionally enriched with the commit created when eligible repairs are applied. */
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

/** A scoped factory repair; no completion roll-up is written before integration acceptance. */
export interface RunPlanRepair {
  changes: string[]
  commit?: string
}

async function recoveredTaskProgress(options: {
  worktree: string
  path: string
  approved: string
  text: string
  checkpoint: Pick<Checkpoint, "base" | "tasks">
  head: string
}): Promise<string> {
  const { worktree, path, approved, text, checkpoint, head } = options
  if (!path.includes("/tasks/")) return text
  const match = frontmatterHeaderPattern.exec(approved)
  if (!match) return text
  const meta = parseYaml(match[1]) as { id: string }
  const progress = checkpoint.tasks[meta.id]
  if (progress?.stage !== "done") return text
  if (!progress.landingOid) {
    throw new Error(`cannot repair task ${meta.id}: missing landing OID`)
  }
  const recovered = withFrontmatter(text, {
    status: "done",
    merged_as: JSON.stringify(progress.landingOid),
  })
  if (text !== recovered) {
    await gitOk(worktree, ["merge-base", "--is-ancestor", progress.landingOid, head])
  }
  return recovered
}

async function commitRunPlanRepair(
  worktree: string,
  plan: Pick<Plan, "relPath" | "slug">,
): Promise<string | undefined> {
  await gitOk(worktree, ["add", "-A", "--", plan.relPath])
  const changed = await gitOk(worktree, ["diff", "--cached", "--name-only", "--", plan.relPath])
  if (changed.trim() === "") return undefined
  await gitOk(worktree, [
    "commit",
    "--only",
    "-m",
    `fix(plan): repair ${plan.slug} record`,
    "--",
    plan.relPath,
  ])
  return revParse(worktree, "HEAD")
}

/**
 * Repair an owned plan worktree from its approved revision, preserving committed
 * progress and recovering deleted/reset done packets from the host checkpoint.
 * Only this plan is committed; implementation files and other plans are untouched.
 * One deterministic attempt is verified immediately, never retried in a loop.
 * @throws {Error} When approved content or landing evidence is unavailable, or repair fails verification.
 */
export async function repairRunPlanRecord(
  worktree: string,
  plan: Pick<Plan, "relPath" | "slug">,
  checkpoint: Pick<Checkpoint, "base" | "tasks">,
): Promise<RunPlanRepair> {
  const head = await revParse(worktree, "HEAD")
  const files = await planRecordFiles(worktree, checkpoint.base, plan.relPath)
  if (files.length === 0) throw new Error(`approved plan record is unavailable: ${plan.relPath}`)
  const currentFiles = await planRecordFiles(worktree, head, plan.relPath)
  const documents = await Promise.all(
    files.map(async (path) => {
      const approved = await gitOk(worktree, ["show", `${checkpoint.base}:${path}`])
      const current = await git(worktree, ["show", `${head}:${path}`])
      const rebuilt = repairedPlanDocument(
        path,
        approved,
        current.code === 0 ? current.stdout : undefined,
      )
      const text = await recoveredTaskProgress({
        worktree,
        path,
        approved,
        text: rebuilt,
        checkpoint,
        head,
      })
      return {
        path,
        text,
        changed: text !== (await readFile(join(worktree, path), "utf8").catch(() => undefined)),
      }
    }),
  )
  const dirty = await gitOk(worktree, ["status", "--porcelain", "--", plan.relPath])
  const changes = [
    ...currentFiles.filter((path) => !files.includes(path)),
    ...documents.filter((doc) => doc.changed).map((doc) => doc.path),
  ]
  if (dirty.trim() !== "") changes.push("uncommitted plan-record edits")
  if (changes.length === 0) return { changes }

  await gitOk(worktree, [
    "restore",
    `--source=${checkpoint.base}`,
    "--staged",
    "--worktree",
    "--",
    plan.relPath,
  ])
  await gitOk(worktree, ["clean", "-fdq", "--", plan.relPath])
  await Promise.all(documents.map((doc) => writeFile(join(worktree, doc.path), doc.text)))
  const commit = await commitRunPlanRepair(worktree, plan)
  const remaining = await planRecordIntegrityIssues(worktree, plan.relPath, checkpoint.base, "HEAD")
  if (remaining.length > 0)
    throw new Error(`plan-record repair did not close: ${remaining.join("; ")}`)
  return { changes, commit }
}

/** Read one task packet's host-owned frontmatter fields. */
async function readTaskKind(path: string): Promise<PlanTaskStatus> {
  const text = await readFile(path, "utf8").catch(() => "")
  const match = frontmatterHeaderPattern.exec(text)
  let meta: Record<string, unknown> = {}
  try {
    const parsed: unknown = match ? parseYaml(match[1]) : undefined
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      meta = parsed as Record<string, unknown>
    }
  } catch {
    // Malformed packets still count as unfinished; never omit them from completion.
  }
  const id = typeof meta.id === "string" && meta.id.trim() !== "" ? meta.id : undefined
  return {
    id: id ?? path,
    status: id ? (normalizeTaskStatus(meta.status) ?? "unknown") : "unknown",
    kind: meta.kind === "chore" ? "chore" : "task",
    gated: id !== undefined && meta.gated === true,
    merged_as: typeof meta.merged_as === "string" ? meta.merged_as : "",
  }
}

/** Audit a single published plan directory. Never writes. */
export async function assessPlan(root: string, slug: string): Promise<PlanAssessment | undefined> {
  const dir = join(root, "docs", "plans", slug)
  const entries = await readdir(dir).catch(() => undefined)
  if (!entries) {
    return undefined
  }

  let planStatus: PlanStatus = "todo"
  if (entries.includes("PLAN.md")) {
    const text = await readFile(join(dir, "PLAN.md"), "utf8")
    const match = frontmatterHeaderPattern.exec(text)
    if (match) {
      const found = repairStatusPattern.exec(match[1])
      planStatus = (found && normalizePlanStatus(found[1].trim())) || "todo"
    }
  }

  const taskFiles = entries.includes("tasks")
    ? (await readdir(join(dir, "tasks")).catch(() => [] as string[]))
        .filter((name) => taskFilenamePattern.test(name))
        .sort()
    : []
  const tasks = await Promise.all(taskFiles.map((name) => readTaskKind(join(dir, "tasks", name))))

  const runnable = tasks.filter((task) => !task.gated)
  const done = runnable.filter(
    (task) => task.status === "done" && task.merged_as.trim() !== "",
  ).length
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
      ? planStatus === "completed" &&
        statusMarker === "completed" &&
        assessment.rollup === "completed"
      : statusMarker !== "completed" && assessment.rollup !== "completed",
  }
}

/** Sorted published directory names matching the plan naming convention under docs/plans/. */
export async function publishedPlans(root: string): Promise<string[]> {
  const entries = await readdir(join(root, "docs", "plans"), {
    withFileTypes: true,
  }).catch(() => [])
  return entries
    .filter((entry) => entry.isDirectory() && planDirectoryPattern.test(entry.name))
    .map((entry) => entry.name)
    .sort()
}

/**
 * Audit every published plan and return the repairs its task packets imply,
 * without writing anything. A plan is complete when every non-gated task is
 * done and carried a merged_as OID; all three plan status records must then say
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

  const assessments = await Promise.all(slugs.map((slug) => assessPlan(root, slug)))
  for (const [index, assessment] of assessments.entries()) {
    const slug = slugs[index]
    classifyAssessment(slug, assessment, { healthy, repaired, flagged })
  }

  return { healthy, repaired, flagged }
}

function classifyAssessment(
  slug: string,
  assessment: PlanAssessment | undefined,
  report: Pick<RepairReport, "healthy" | "repaired" | "flagged">,
): void {
  if (!assessment) {
    return
  }
  const completedRecord =
    assessment.planStatus === "completed" ||
    assessment.statusMarker === "completed" ||
    assessment.rollup === "completed"
  if (completedRecord && !assessment.allTasksDone) {
    report.flagged.push(
      `${slug}: recorded as completed but ${assessment.runnable - assessment.done} runnable task(s) are not done — left untouched for a human`,
    )
    return
  }
  if (assessment.aligned) {
    report.healthy.push(slug)
    return
  }
  if (!assessment.allTasksDone) {
    classifyIncompletePlan(slug, assessment, report)
    return
  }
  report.repaired.push({ slug, changes: proposedChanges(assessment) })
}

function classifyIncompletePlan(
  slug: string,
  assessment: PlanAssessment,
  report: Pick<RepairReport, "healthy" | "flagged">,
): void {
  if (assessment.statusMarker === "completed" || assessment.rollup === "completed") {
    report.flagged.push(
      `${slug}: task records and status records disagree — left untouched for a human`,
    )
  } else {
    report.healthy.push(slug)
  }
}

function proposedChanges(assessment: PlanAssessment): string[] {
  const changes: string[] = []
  if (assessment.planStatus !== "completed") {
    changes.push(`PLAN.md status: ${assessment.planStatus} → completed`)
  }
  if (assessment.statusMarker !== "completed") {
    changes.push(`STATUS.md status: ${assessment.statusMarker ?? "none"} → completed`)
  }
  if (assessment.rollup !== "completed") {
    changes.push(
      `roll-up row: ${assessment.rollup ?? "absent"} → complete (${assessment.done}/${assessment.runnable})`,
    )
  }
  return changes
}

/** A fresh `repair/<date>` branch name, suffixed when the day's branch exists. */
async function freshRepairBranch(root: string): Promise<string> {
  const base = `repair/${new Date().toISOString().slice(0, 10)}`
  let branch = base
  // Branch-name probing is inherently sequential: each next name depends on the prior result.
  // biome-ignore lint/performance/noAwaitInLoops: The next candidate depends on whether this branch exists.
  for (let i = 2; await branchExists(root, branch); i++) {
    branch = `${base}-${i}`
  }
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
  const report: RepairReport = {
    healthy: scan.healthy,
    repaired: [...scan.repaired],
    flagged: [...scan.flagged],
  }
  if (report.repaired.length === 0) {
    return report
  }
  if (!(await statusClean(root))) {
    report.repaired = []
    report.flagged.push("working tree is not clean — commit or stash before /makina-repair writes")
    return report
  }

  const current = await scanPlanRepairs(root)
  const eligible = new Set(current.repaired.map((repair) => repair.slug))
  if (report.repaired.some((repair) => !eligible.has(repair.slug))) {
    report.repaired = []
    report.flagged.push("plan records changed since the scan — refusing stale repairs")
    return report
  }

  if (mode === "branch") {
    const branch = await freshRepairBranch(root)
    await gitOk(root, ["checkout", "-b", branch])
    report.branch = branch
  }
  const present = await writeRepairs(root, report.repaired)
  await gitOk(root, ["add", "--", ...present])
  await gitOk(root, [
    "commit",
    "-m",
    `chore: repair plan status records\n\nPlans: ${report.repaired.map((r) => r.slug).join(", ")}`,
  ])
  report.commit = (await gitOk(root, ["rev-parse", "HEAD"])).trim()
  log(
    `repair: committed ${report.repaired.length} plan(s)${report.branch ? ` on new branch ${report.branch}` : " on the current branch"} as ${report.commit.slice(0, 10)}`,
  )
  return report
}

async function writeRepairs(root: string, repairs: PlanRepair[]): Promise<Set<string>> {
  const touched = new Set<string>(["docs/plans/STATUS.md"])
  // Plan status and roll-up writes share the same board and must remain ordered.
  for (const repair of repairs) {
    // biome-ignore lint/performance/noAwaitInLoops: The roll-up board is shared and each row mutation must complete in order.
    await writeOneRepair(root, repair, touched)
  }
  const paths = [...touched]
  const existence = await Promise.all(
    paths.map((path) =>
      readFile(join(root, path)).then(
        () => true,
        () => false,
      ),
    ),
  )
  return new Set(paths.filter((_path, index) => existence[index]))
}

async function writeOneRepair(
  root: string,
  repair: PlanRepair,
  touched: Set<string>,
): Promise<void> {
  const dir = join(root, "docs", "plans", repair.slug)
  await writeStatusMarker(join(dir, "PLAN.md"), "completed")
  await writeStatusMarker(join(dir, "STATUS.md"), "completed")
  touched.add(`docs/plans/${repair.slug}/PLAN.md`)
  touched.add(`docs/plans/${repair.slug}/STATUS.md`)
  const assessment = await assessPlan(root, repair.slug)
  await recordRollupRow(
    root,
    repair.slug,
    ROLLUP_COMPLETE,
    `${assessment?.done ?? 0}/${assessment?.runnable ?? 0}`,
  )
}
