import { parse as parseYaml } from "yaml"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import type { Plan, Task, TaskKind, TaskStatus } from "./types.ts"

export class PlanError extends Error {}

const FILE_PATTERN = /^(\d{4})-([a-z0-9-]+)\.md$/
const STATUSES: TaskStatus[] = ["todo", "in_progress", "in_review", "done", "failed"]
const KINDS: TaskKind[] = ["task", "chore"]

/**
 * Load and validate a Makina-style plan directory. Mirrors the plan authoring
 * contract: frontmatter fields, one DAG, one falsifiable Done when per task,
 * and the three ARCHITECTURE declarations.
 */
export async function loadPlan(planDir: string): Promise<Plan> {
  const entries = await readdir(planDir).catch(() => {
    throw new PlanError(`plan directory not found: ${planDir}`)
  })

  const has = (name: string) => entries.includes(name)
  if (!has("SCOPE.md")) throw new PlanError(`plan is missing SCOPE.md`)
  if (!has("ARCHITECTURE.md")) throw new PlanError(`plan is missing ARCHITECTURE.md`)
  if (!has("STATUS.md")) throw new PlanError(`plan is missing STATUS.md`)
  if (!has("tasks")) throw new PlanError("plan has no tasks/ directory — historical monolithic task-list plans are inert records, not executable inputs")

  const architecture = await readFile(join(planDir, "ARCHITECTURE.md"), "utf8")
  for (const section of ["## Invariants", "## State", "## Untrusted inputs"]) {
    if (!architecture.includes(section)) {
      throw new PlanError(`ARCHITECTURE.md is missing the '${section}' declaration`)
    }
  }

  const taskFiles = (await readdir(join(planDir, "tasks"))).filter((name) => name.endsWith(".md")).sort()
  if (taskFiles.length === 0) throw new PlanError("plan has no task documents")

  const tasks: Task[] = []
  const ids = new Set<string>()
  for (const name of taskFiles) {
    const task = await loadTask(join(planDir, "tasks", name), name)
    if (ids.has(task.id)) throw new PlanError(`duplicate task id '${task.id}'`)
    ids.add(task.id)
    tasks.push(task)
  }

  // DAG resolution and cycle detection.
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!ids.has(dep)) throw new PlanError(`task '${task.id}' depends on unknown task '${dep}'`)
    }
  }
  const state = new Map<string, number>()
  const depth = (id: string, stack: string[]): number => {
    if (stack.includes(id)) throw new PlanError(`dependency cycle: ${[...stack, id].join(" -> ")}`)
    if (state.has(id)) return state.get(id)!
    const task = tasks.find((t) => t.id === id)!
    let level = 0
    for (const dep of task.dependsOn) level = Math.max(level, depth(dep, [...stack, id]) + 1)
    state.set(id, level)
    return level
  }
  for (const task of tasks) depth(task.id, [])

  if (tasks.every((task) => task.gated)) {
    throw new PlanError("every task is gated — the factory would report Completed without dispatching anything")
  }

  const scope = await readFile(join(planDir, "SCOPE.md"), "utf8").catch(() => {
    throw new PlanError("plan is missing SCOPE.md")
  })

  const slug = planDir.split("/").filter(Boolean).pop()!
  return { dir: planDir, relPath: planDir, slug, scope, architecture, tasks }
}

async function loadTask(path: string, name: string): Promise<Task> {
  const text = await readFile(path, "utf8")
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) throw new PlanError(`${name}: missing YAML frontmatter`)
  let meta: Record<string, unknown>
  try {
    meta = parseYaml(match[1]) as Record<string, unknown>
  } catch (error) {
    throw new PlanError(`${name}: frontmatter is not valid YAML: ${(error as Error).message}`)
  }
  const fileMatch = FILE_PATTERN.exec(name)
  if (!fileMatch) throw new PlanError(`${name}: task filename must be WWSS-task-id.md`)

  const id = meta.id
  if (typeof id !== "string" || id.trim() === "") throw new PlanError(`${name}: frontmatter needs an id`)
  if (id !== fileMatch[2]) throw new PlanError(`${name}: filename id '${fileMatch[2]}' does not match frontmatter id '${id}'`)
  if (typeof meta.title !== "string" || meta.title.trim() === "") throw new PlanError(`${name}: frontmatter needs a title`)
  if (typeof meta.workstream !== "string" || !/^\d{4}$/.test(meta.workstream)) {
    throw new PlanError(`${name}: frontmatter needs a four-digit workstream`)
  }
  if (!KINDS.includes(meta.kind as TaskKind)) throw new PlanError(`${name}: kind must be 'task' or 'chore'`)
  if (!STATUSES.includes(meta.status as TaskStatus)) {
    throw new PlanError(`${name}: status must be one of ${STATUSES.join(", ")}`)
  }
  const dependsOn = meta.depends_on ?? []
  if (!Array.isArray(dependsOn) || dependsOn.some((dep) => typeof dep !== "string")) {
    throw new PlanError(`${name}: depends_on must be a list of task ids`)
  }
  if (typeof meta.gated !== "boolean") throw new PlanError(`${name}: gated must be a boolean`)
  const touches = meta.touches ?? []
  if (!Array.isArray(touches) || touches.some((t) => typeof t !== "string")) {
    throw new PlanError(`${name}: touches must be a list of repository-relative paths`)
  }
  const mergedAs = typeof meta.merged_as === "string" ? meta.merged_as : ""
  if ((meta.status as TaskStatus) === "done" && mergedAs.trim() === "") {
    throw new PlanError(`${name}: status 'done' requires merged_as to record the landing commit`)
  }

  const body = match[2]
  const doneWhenLines = [...body.matchAll(/^- \*\*Done when:\*\*(.+)$/gm)].map((m) => m[1].trim())
  if (doneWhenLines.length === 0) {
    throw new PlanError(`${name}: missing a '- **Done when:**' criterion`)
  }
  if (doneWhenLines.length > 1) {
    throw new PlanError(`${name}: more than one '- **Done when:**' — a task is one independently failing proof`)
  }
  const doneWhen = doneWhenLines[0]
  if (doneWhen.replace(/\[INV-\d+(?:, ?INV-\d+)*\]/g, "").trim().length < 8) {
    throw new PlanError(`${name}: the Done when does not name an in-repo observation`)
  }
  if (!body.includes("**Steps:**")) throw new PlanError(`${name}: missing ordered '**Steps:**'`)

  return {
    file: name.replace(/\.md$/, ""),
    id,
    title: meta.title,
    workstream: meta.workstream,
    kind: meta.kind as TaskKind,
    dependsOn: dependsOn as string[],
    gated: meta.gated,
    touches: touches as string[],
    status: meta.status as TaskStatus,
    mergedAs: mergedAs,
    body,
    doneWhen,
  }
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