import { parse as parseYaml } from "yaml"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import type { Plan, PlanStatus, Task, TaskKind, TaskStatus } from "./types.ts"

export class PlanError extends Error {}

const FILE_PATTERN = /^(\d{4})-([a-z0-9-]+)\.md$/
const PLAN_STATUSES: PlanStatus[] = ["todo", "in_progress", "completed", "failed"]
const STATUSES: TaskStatus[] = ["todo", "in_progress", "in_review", "done", "failed"]
const KINDS: TaskKind[] = ["task", "chore"]
const LOCKFILE_PATHS = new Set([
  "Cargo.lock",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
])

/** Normalize the common authoring synonym to the factory's canonical status. */
export function normalizeTaskStatus(value: unknown): TaskStatus | undefined {
  const status = value === "planned" ? "todo" : value
  return STATUSES.includes(status as TaskStatus) ? (status as TaskStatus) : undefined
}

/** Normalize the common authoring synonyms to the factory's canonical plan status. */
export function normalizePlanStatus(value: unknown): PlanStatus | undefined {
  if (typeof value !== "string") return undefined
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, "_")
  const status = key === "planned" || key === "not_started" ? "todo" : key === "done" || key === "complete" ? "completed" : key
  return PLAN_STATUSES.includes(status as PlanStatus) ? (status as PlanStatus) : undefined
}

interface PlanDocument {
  status: PlanStatus
  dependsOn: string[]
  issues: string[]
}

/**
 * Read `PLAN.md`'s frontmatter: the plan-level `depends_on` list (sibling plan
 * slugs) and its `status`. Missing frontmatter is tolerated — a plan simply
 * starts as `todo` with no dependencies — but a present field must be
 * well-formed, and a malformed one is an authoring issue.
 */
export async function parsePlanDocument(path: string): Promise<PlanDocument> {
  const text = await readFile(path, "utf8").catch(() => "")
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) return { status: "todo", dependsOn: [], issues: [] }
  let meta: Record<string, unknown>
  try {
    meta = parseYaml(match[1]) as Record<string, unknown>
  } catch (error) {
    return { status: "todo", dependsOn: [], issues: [`PLAN.md: frontmatter is not valid YAML: ${(error as Error).message}`] }
  }
  const issues: string[] = []
  const status = meta.status === undefined ? "todo" : normalizePlanStatus(meta.status)
  if (!status) issues.push(`PLAN.md: status must be one of ${PLAN_STATUSES.join(", ")}`)
  const dependsOn = meta.depends_on ?? []
  if (!Array.isArray(dependsOn) || dependsOn.some((dep) => typeof dep !== "string")) {
    issues.push("PLAN.md: depends_on must be a list of plan slugs")
  }
  return { status: status ?? "todo", dependsOn: Array.isArray(dependsOn) ? (dependsOn as string[]) : [], issues }
}

export interface PlanValidation {
  plan?: Plan
  /** Every independent authoring issue, not just the first. */
  issues: string[]
}

/**
 * Validate a Makina-style plan directory against the authoring contract and
 * return every independent issue at once — layout, frontmatter, the DAG,
 * architecture declarations, invariant closure, and grain. The plan is
 * returned only when it would publish.
 */
export async function validatePlan(planDir: string): Promise<PlanValidation> {
  const issues: string[] = []

  const entries = await readdir(planDir).catch(() => undefined)
  if (!entries) return { issues: [`plan directory not found: ${planDir}`] }

  for (const doc of ["PLAN.md", "ARCHITECTURE.md", "STATUS.md"]) {
    if (!entries.includes(doc)) issues.push(`plan is missing ${doc}`)
  }
  if (!entries.includes("tasks")) {
    issues.push("plan has no tasks/ directory — historical monolithic task-list plans are inert records, not executable inputs")
  }

  const planDoc = entries.includes("PLAN.md")
    ? await parsePlanDocument(join(planDir, "PLAN.md"))
    : { status: "todo" as PlanStatus, dependsOn: [] as string[], issues: [] as string[] }
  issues.push(...planDoc.issues)

  const architecture = entries.includes("ARCHITECTURE.md")
    ? await readFile(join(planDir, "ARCHITECTURE.md"), "utf8").catch(() => "")
    : ""
  for (const section of ["## Invariants", "## State", "## Untrusted inputs"]) {
    if (architecture && !architecture.includes(section)) {
      issues.push(`ARCHITECTURE.md is missing the '${section}' declaration`)
    }
  }
  const declaredInvariants = new Set(
    [...architecture.matchAll(/^\|\s*(INV-\d+)\s*\|/gm)].map((match) => match[1]),
  )

  const tasks: Task[] = []
  const seen = new Set<string>()
  if (entries.includes("tasks")) {
    const taskFiles = (await readdir(join(planDir, "tasks")).catch(() => []) as string[])
      .filter((name) => name.endsWith(".md"))
      .sort()
    if (taskFiles.length === 0) issues.push("plan has no task documents")
    for (const name of taskFiles) {
      const result = await parseTask(join(planDir, "tasks", name), name)
      if (result.task) {
        if (seen.has(result.task.id)) issues.push(`duplicate task id '${result.task.id}'`)
        seen.add(result.task.id)
        tasks.push(result.task)
      }
      issues.push(...result.issues)
    }
  }

  const ids = new Map(tasks.map((task) => [task.id, task]))
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!ids.has(dep)) issues.push(`task '${task.id}' depends on unknown task '${dep}'`)
    }
  }
  const state = new Map<string, number>()
  const depth = (id: string, stack: string[]): number => {
    if (stack.includes(id)) {
      issues.push(`dependency cycle: ${[...stack, id].join(" -> ")}`)
      return 0
    }
    if (state.has(id)) return state.get(id)!
    const task = ids.get(id)
    if (!task) return 0
    let level = 0
    for (const dep of task.dependsOn) level = Math.max(level, depth(dep, [...stack, id]) + 1)
    state.set(id, level)
    return level
  }
  for (const task of tasks) depth(task.id, [])

  if (tasks.length > 0 && tasks.every((task) => task.gated)) {
    issues.push("every task is gated — the factory would report Completed without dispatching anything")
  }

  // Invariant closure: every declared INV id is proven by some task, and no
  // task cites an id the plan does not declare.
  for (const id of declaredInvariants) {
    if (!tasks.some((task) => task.body.includes(id) || task.doneWhen.includes(id))) {
      issues.push(`invariant '${id}' is declared but no task's Done when proves it`)
    }
  }
  for (const task of tasks) {
    for (const ref of new Set([...(task.body.matchAll(/INV-\d+/g) ?? [])].map((match) => match[0]).concat([...(task.doneWhen.matchAll(/INV-\d+/g) ?? [])].map((match) => match[0])))) {
      if (!declaredInvariants.has(ref)) issues.push(`task '${task.id}' cites '${ref}' which ARCHITECTURE.md does not declare`)
    }
  }

  // Grain: a task is a closed intern packet.
  for (const task of tasks) {
    const numberedSteps = [...task.body.matchAll(/^\d+\.\s/gm)].length
    if (numberedSteps > 6) issues.push(`task '${task.id}' has ${numberedSteps} numbered steps — more than six is too coarse; split it`)
    if (task.kind !== "chore") {
      for (const touch of task.touches) {
        if (touch.includes("/**")) {
          issues.push(`task '${task.id}' claims a '${touch}' glob — a construction task claiming a whole tree has not been cut finely enough`)
        }
      }
      const packageProofs = [...task.doneWhen.matchAll(/cargo (?:test|check) -p/g)].length
      if (packageProofs >= 2) {
        issues.push(`task '${task.id}': one Done when naming two independently runnable package proofs — those are two tasks`)
      }
    }
  }
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      if (tasks[i].kind === "chore" || tasks[j].kind === "chore") continue
      const shared = tasks[i].touches.filter((path) => tasks[j].touches.includes(path) && !LOCKFILE_PATHS.has(path.split("/").pop()!))
      if (shared.length > 0) {
        issues.push(`tasks '${tasks[i].id}' and '${tasks[j].id}' both claim '${shared[0]}' — two intern tasks may not list the same non-lockfile mutation path; sequence them with depends_on or split`)
      }
    }
  }

  if (issues.length > 0) return { issues }

  const scope = entries.includes("PLAN.md")
    ? await readFile(join(planDir, "PLAN.md"), "utf8")
    : ""
  const slug = planDir.split("/").filter(Boolean).pop()!
  return { plan: { dir: planDir, relPath: planDir, slug, dependsOn: planDoc.dependsOn, status: planDoc.status, scope, architecture, tasks }, issues: [] }
}

/**
 * Load a validated plan, throwing the first issue when the plan would not
 * publish (with the count of the remaining issues).
 */
export async function loadPlan(planDir: string): Promise<Plan> {
  const { plan, issues } = await validatePlan(planDir)
  if (!plan) {
    throw new PlanError(issues.length > 1 ? `${issues[0]} (+${issues.length - 1} more issue(s))` : issues[0])
  }
  return plan
}

interface TaskResult {
  task?: Task
  issues: string[]
}

async function parseTask(path: string, name: string): Promise<TaskResult> {
  const issues: string[] = []
  const where = (message: string) => `${name}: ${message}`
  const text = await readFile(path, "utf8")
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) return { issues: [where("missing YAML frontmatter")] }
  let meta: Record<string, unknown>
  try {
    meta = parseYaml(match[1]) as Record<string, unknown>
  } catch (error) {
    return { issues: [where(`frontmatter is not valid YAML: ${(error as Error).message}`)] }
  }
  const fileMatch = FILE_PATTERN.exec(name)
  if (!fileMatch) return { issues: [where("task filename must be WWSS-task-id.md")] }

  const id = meta.id
  if (typeof id !== "string" || id.trim() === "") return { issues: [where("frontmatter needs an id")] }
  if (id !== fileMatch[2]) issues.push(where(`filename id '${fileMatch[2]}' does not match frontmatter id '${id}'`))
  if (typeof meta.title !== "string" || meta.title.trim() === "") issues.push(where("frontmatter needs a title"))
  if (typeof meta.workstream !== "string" || !/^\d{4}$/.test(meta.workstream)) {
    issues.push(where("frontmatter needs a four-digit workstream"))
  }
  if (!KINDS.includes(meta.kind as TaskKind)) issues.push(where("kind must be 'task' or 'chore'"))
  const status = normalizeTaskStatus(meta.status)
  if (!status) {
    issues.push(where(`status must be one of ${STATUSES.join(", ")}`))
  }
  const dependsOn = meta.depends_on ?? []
  if (!Array.isArray(dependsOn) || dependsOn.some((dep) => typeof dep !== "string")) {
    issues.push(where("depends_on must be a list of task ids"))
  }
  if (typeof meta.gated !== "boolean") issues.push(where("gated must be a boolean"))
  const touches = meta.touches ?? []
  if (!Array.isArray(touches) || touches.some((t) => typeof t !== "string")) {
    issues.push(where("touches must be a list of repository-relative paths"))
  }
  const mergedAs = typeof meta.merged_as === "string" ? meta.merged_as : ""
  if (status === "done" && mergedAs.trim() === "") {
    issues.push(where("status 'done' requires merged_as to record the landing commit"))
  }

  const body = match[2]
  const doneWhenLines = [...body.matchAll(/^- \*\*Done when:\*\*(.+)$/gm)].map((m) => m[1].trim())
  if (doneWhenLines.length === 0) issues.push(where("missing a '- **Done when:**' criterion"))
  if (doneWhenLines.length > 1) issues.push(where("more than one '- **Done when:**' — a task is one independently failing proof"))
  const doneWhen = doneWhenLines[0] ?? ""
  if (doneWhen && doneWhen.replace(/\[INV-\d+(?:, ?INV-\d+)*\]/g, "").trim().length < 8) {
    issues.push(where("the Done when does not name an in-repo observation"))
  }
  if (!body.includes("**Steps:**")) issues.push(where("missing ordered '**Steps:**'"))

  if (issues.length > 0) return { issues }
  const task: Task = {
    file: name.replace(/\.md$/, ""),
    id,
    title: meta.title as string,
    workstream: meta.workstream as string,
    kind: meta.kind as TaskKind,
    dependsOn: dependsOn as string[],
    gated: meta.gated as boolean,
    touches: touches as string[],
    status: status!,
    mergedAs,
    body,
    doneWhen,
  }
  return { task, issues: [] }
}

/** Update a task file's frontmatter fields in place. */
export function withFrontmatter(text: string, updates: Record<string, string>): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
  if (!match) throw new PlanError("missing frontmatter")
  let frontmatter = match[1]
  for (const [key, value] of Object.entries(updates)) {
    const line = `${key}: ${value}`
    const pattern = new RegExp(`^${key}:.*$`, "m")
    if (pattern.test(frontmatter)) {
      frontmatter = frontmatter.replace(pattern, line)
    } else {
      frontmatter += `\n${line}`
    }
  }
  return text.replace(match[0], `---\n${frontmatter}\n---\n`)
}
