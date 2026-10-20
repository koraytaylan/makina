import { lstat, readdir, readFile } from "node:fs/promises"
import { basename, isAbsolute, join } from "node:path"
import { parse as parseYaml } from "yaml"
import { parseExecutionChecks } from "./executionContract.ts"
import {
  frontmatterDocumentPattern,
  frontmatterHeaderPattern,
  markdownExtensionPattern,
  planDirectoryPattern,
  workstreamNumberPattern,
} from "./patterns.ts"
import { parsePlanChecks } from "./planChecks.ts"
import type { Plan, PlanStatus, Task, TaskKind, TaskStatus } from "./types.ts"

/** A plan document or task packet fails the factory's executable-input contract. */
export class PlanError extends Error {}

const FILE_PATTERN = /^(\d{4})-([a-z0-9-]+)\.md$/u
const PLAN_STATUSES: PlanStatus[] = ["todo", "in_progress", "completed", "failed"]
const STATUSES: TaskStatus[] = ["todo", "in_progress", "in_review", "done", "failed"]
const KINDS: TaskKind[] = ["task", "chore"]
const MAX_TASK_STEPS = 6
const MINIMUM_DONE_WHEN_LENGTH = 8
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
  if (typeof value !== "string") {
    return undefined
  }
  const key = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/gu, "_")
  const status =
    key === "planned" || key === "not_started"
      ? "todo"
      : key === "done" || key === "complete"
        ? "completed"
        : key
  return PLAN_STATUSES.includes(status as PlanStatus) ? (status as PlanStatus) : undefined
}

/** Parsed plan-level metadata plus diagnostics; fallback values do not imply validity. */
interface PlanDocument {
  status: PlanStatus
  dependsOn: string[]
  issues: string[]
  checks?: Plan["checks"]
  preflightChecks?: Plan["preflightChecks"]
  setupChecks?: Plan["setupChecks"]
  executionChecks?: Plan["executionChecks"]
}

/**
 * Read `PLAN.md`'s frontmatter: the plan-level `depends_on` list (sibling plan
 * slugs) and its `status`. Missing frontmatter is tolerated — a plan simply
 * starts as `todo` with no dependencies — but a present field must be
 * well-formed, and a malformed one is an authoring issue.
 */
export async function parsePlanDocument(path: string): Promise<PlanDocument> {
  const text = await readFile(path, "utf8").catch(() => "")
  const match = frontmatterHeaderPattern.exec(text)
  if (!match) {
    return { status: "todo", dependsOn: [], issues: [] }
  }
  let meta: Record<string, unknown>
  try {
    meta = parseMetadata(match[1])
  } catch (error) {
    return {
      status: "todo",
      dependsOn: [],
      issues: [`PLAN.md: frontmatter is not valid YAML: ${(error as Error).message}`],
    }
  }
  const issues: string[] = []
  let proofs: Partial<PlanDocument> = {}
  try {
    proofs = parseDocumentChecks(meta)
  } catch (error) {
    issues.push(`PLAN.md: ${(error as Error).message}`)
  }
  const status = meta.status === undefined ? "todo" : normalizePlanStatus(meta.status)
  if (!status) {
    issues.push(`PLAN.md: status must be one of ${PLAN_STATUSES.join(", ")}`)
  }
  const dependsOn = meta.depends_on ?? []
  if (
    !Array.isArray(dependsOn) ||
    dependsOn.some((dep) => typeof dep !== "string" || !planDirectoryPattern.test(dep))
  ) {
    issues.push("PLAN.md: depends_on must be a list of plan slugs")
  }
  if (Array.isArray(dependsOn) && new Set(dependsOn).size !== dependsOn.length) {
    issues.push("PLAN.md: depends_on contains duplicate plan slugs")
  }
  return {
    status: status ?? "todo",
    dependsOn: Array.isArray(dependsOn) ? (dependsOn as string[]) : [],
    issues,
    ...proofs,
  }
}

function parseDocumentChecks(meta: Record<string, unknown>): Partial<PlanDocument> {
  const checks = parsePlanChecks(meta.checks, "integration")
  const preflightChecks = parsePlanChecks(meta.preflight_checks, "integration")
  const setupChecks = parsePlanChecks(meta.setup_checks, "task")
  const executionChecks = parseExecutionChecks(meta.execution_checks)
  return {
    ...(checks ? { checks } : {}),
    ...(preflightChecks ? { preflightChecks } : {}),
    ...(setupChecks ? { setupChecks } : {}),
    ...(executionChecks ? { executionChecks } : {}),
  }
}

/** Validation result with a usable plan only when no independent authoring issues remain. */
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
  const unsafe = await unsafeLayoutIssues(planDir)
  if (unsafe.length > 0) {
    return { issues: unsafe }
  }
  const entries = await readdir(planDir).catch(() => undefined)
  if (!entries) {
    return { issues: [`plan directory not found: ${planDir}`] }
  }
  issues.push(...requiredDocumentIssues(entries))
  if (!entries.includes("tasks")) {
    issues.push(
      "plan has no tasks/ directory — historical monolithic task-list plans are inert records, not executable inputs",
    )
  }
  const planDoc = entries.includes("PLAN.md")
    ? await parsePlanDocument(join(planDir, "PLAN.md"))
    : {
        status: "todo" as PlanStatus,
        dependsOn: [] as string[],
        issues: [] as string[],
      }
  issues.push(...planDoc.issues)
  if (planDoc.dependsOn.includes(basename(planDir))) {
    issues.push("PLAN.md: a plan cannot depend on itself")
  }
  const architecture = entries.includes("ARCHITECTURE.md")
    ? await readFile(join(planDir, "ARCHITECTURE.md"), "utf8").catch(() => "")
    : ""
  issues.push(...architectureIssues(architecture))
  const taskLoad = await loadPlanTasks(planDir, entries.includes("tasks"))
  issues.push(...taskLoad.issues)
  const tasks = taskLoad.tasks
  issues.push(...validateTaskGraph(tasks))
  issues.push(...validateInvariantClosure(tasks, invariantIds(architecture)))
  issues.push(...validateTaskGrain(tasks))
  issues.push(...validateTouchClaims(tasks))
  if (issues.length > 0) {
    return { issues }
  }

  const plan = await materializePlan(planDir, planDoc, architecture, tasks)
  // Execution readiness is contextual (including verified saved progress), not a parsing precondition.
  return { plan, issues: [] }
}

async function materializePlan(
  planDir: string,
  planDoc: PlanDocument,
  architecture: string,
  tasks: Task[],
): Promise<Plan> {
  return {
    dir: planDir,
    relPath: planDir,
    slug: basename(planDir),
    dependsOn: planDoc.dependsOn,
    status: planDoc.status,
    scope: await readFile(join(planDir, "PLAN.md"), "utf8"),
    architecture,
    tasks,
    ...(planDoc.checks ? { checks: planDoc.checks } : {}),
    ...(planDoc.preflightChecks ? { preflightChecks: planDoc.preflightChecks } : {}),
    ...(planDoc.setupChecks ? { setupChecks: planDoc.setupChecks } : {}),
    ...(planDoc.executionChecks ? { executionChecks: planDoc.executionChecks } : {}),
  }
}

function parseMetadata(text: string): Record<string, unknown> {
  const value: unknown = parseYaml(text)
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PlanError("frontmatter must be a mapping")
  }
  return value as Record<string, unknown>
}

/** Plans are copied and later restored by the host; links and special files cannot be trusted. */
async function unsafeLayoutIssues(path: string): Promise<string[]> {
  const info = await lstat(path).catch(() => undefined)
  if (!info) {
    return [`plan path is unavailable: ${path}`]
  }
  if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) {
    return [`plan contains a symlink or special file: ${path}`]
  }
  if (!info.isDirectory()) {
    return []
  }
  const children = await readdir(path)
  return (await Promise.all(children.map((child) => unsafeLayoutIssues(join(path, child))))).flat()
}

function requiredDocumentIssues(entries: string[]): string[] {
  return ["PLAN.md", "ARCHITECTURE.md", "STATUS.md"]
    .filter((document) => !entries.includes(document))
    .map((document) => `plan is missing ${document}`)
}

async function loadPlanTasks(
  planDir: string,
  hasTaskDirectory: boolean,
): Promise<{ tasks: Task[]; issues: string[] }> {
  if (!hasTaskDirectory) {
    return { tasks: [], issues: [] }
  }
  const taskDir = join(planDir, "tasks")
  const files = ((await readdir(taskDir).catch(() => [])) as string[])
    .filter((name) => name.endsWith(".md"))
    .sort((left, right) => left.localeCompare(right))
  const results = await Promise.all(files.map((name) => parseTask(join(taskDir, name), name)))
  const tasks: Task[] = []
  const issues = files.length === 0 ? ["plan has no task documents"] : []
  const seen = new Set<string>()
  for (const result of results) {
    issues.push(...result.issues)
    if (!result.task) {
      continue
    }
    if (seen.has(result.task.id)) {
      issues.push(`duplicate task id '${result.task.id}'`)
    }
    seen.add(result.task.id)
    tasks.push(result.task)
  }
  return { tasks, issues }
}

function validateTaskGraph(tasks: Task[]): string[] {
  const issues: string[] = []
  const byId = new Map(tasks.map((task) => [task.id, task]))
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!byId.has(dependency)) {
        issues.push(`task '${task.id}' depends on unknown task '${dependency}'`)
      } else if (
        !task.gated &&
        byId.get(dependency)?.gated &&
        byId.get(dependency)?.status !== "done"
      ) {
        issues.push(`task '${task.id}' depends on unfinished gated task '${dependency}'`)
      }
    }
  }
  const depths = new Map<string, number>()
  const context = { byId, depths, issues }
  for (const task of tasks) {
    taskDepth(task.id, context, [])
  }
  if (tasks.length > 0 && tasks.every((task) => task.gated)) {
    issues.push(
      "every task is gated — the factory would report Completed without dispatching anything",
    )
  }
  return issues
}

function taskDepth(
  id: string,
  context: {
    byId: Map<string, Task>
    depths: Map<string, number>
    issues: string[]
  },
  stack: string[],
): number {
  const { byId, depths, issues } = context
  if (stack.includes(id)) {
    issues.push(`dependency cycle: ${[...stack, id].join(" -> ")}`)
    return 0
  }
  const cached = depths.get(id)
  if (cached !== undefined) {
    return cached
  }
  const task = byId.get(id)
  if (!task) {
    return 0
  }
  const depth = task.dependsOn.reduce(
    (level, dependency) => Math.max(level, taskDepth(dependency, context, [...stack, id]) + 1),
    0,
  )
  depths.set(id, depth)
  return depth
}

function invariantIds(architecture: string): Set<string> {
  return new Set([...architecture.matchAll(/^\|\s*(INV-\d+)\s*\|/gmu)].map((match) => match[1]))
}

function architectureIssues(architecture: string): string[] {
  const requiredSections = ["## Invariants", "## State", "## Untrusted inputs"]
  return requiredSections
    .filter((section) => !architecture.includes(section))
    .map((section) => `ARCHITECTURE.md is missing the '${section}' declaration`)
}

function validateInvariantClosure(tasks: Task[], declared: Set<string>): string[] {
  const issues: string[] = []
  for (const id of declared) {
    if (!tasks.some((task) => new Set(task.doneWhen.match(/INV-\d+/gu)).has(id))) {
      issues.push(`invariant '${id}' is declared but no task's Done when proves it`)
    }
  }
  for (const task of tasks) {
    const references = new Set([
      ...[...task.body.matchAll(/INV-\d+/gu)].map((match) => match[0]),
      ...[...task.doneWhen.matchAll(/INV-\d+/gu)].map((match) => match[0]),
    ])
    for (const reference of references) {
      if (!declared.has(reference)) {
        issues.push(`task '${task.id}' cites '${reference}' which ARCHITECTURE.md does not declare`)
      }
    }
  }
  return issues
}

function validateTaskGrain(tasks: Task[]): string[] {
  const issues: string[] = []
  for (const task of tasks) {
    const numberedSteps = [...task.body.matchAll(/^\d+\.\s/gmu)].length
    if (numberedSteps > MAX_TASK_STEPS) {
      issues.push(
        `task '${task.id}' has ${numberedSteps} numbered steps — more than six is too coarse; split it`,
      )
    }
    if (task.kind === "chore") {
      continue
    }
    for (const touch of task.touches) {
      if (touch.includes("/**")) {
        issues.push(
          `task '${task.id}' claims a '${touch}' glob — a construction task claiming a whole tree has not been cut finely enough`,
        )
      }
    }
    if ([...task.doneWhen.matchAll(/cargo (?:test|check) -p/gu)].length >= 2) {
      issues.push(
        `task '${task.id}': one Done when naming two independently runnable package proofs — those are two tasks`,
      )
    }
  }
  return issues
}

/** Collect dependency reachability without recursing through invalid cycles. */
function dependencyAncestors(task: Task, byId: Map<string, Task>): Set<string> {
  const ancestors = new Set<string>()
  const pending = [...task.dependsOn]
  while (pending.length > 0) {
    const id = pending.pop()!
    if (ancestors.has(id)) {
      continue
    }
    ancestors.add(id)
    pending.push(...(byId.get(id)?.dependsOn ?? []))
  }
  return ancestors
}

function validateTouchClaims(tasks: Task[]): string[] {
  const issues: string[] = []
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const ancestors = new Map(tasks.map((task) => [task.id, dependencyAncestors(task, byId)]))
  for (const [index, task] of tasks.entries()) {
    for (const other of tasks.slice(index + 1)) {
      if (
        task.kind === "chore" ||
        other.kind === "chore" ||
        ancestors.get(task.id)?.has(other.id) ||
        ancestors.get(other.id)?.has(task.id)
      ) {
        continue
      }
      const shared = task.touches.find(
        (path) => other.touches.includes(path) && !LOCKFILE_PATHS.has(path.split("/").pop()!),
      )
      if (shared) {
        issues.push(
          `tasks '${task.id}' and '${other.id}' both claim '${shared}' — two intern tasks may not list the same non-lockfile mutation path; sequence them with depends_on or split`,
        )
      }
    }
  }
  return issues
}

/** New authored plans must be unattended factory implementation, never external gates. */
export function gatedTaskIssue(plan: Plan): string | undefined {
  const gated = plan.tasks.find((task) => task.gated)
  return gated
    ? `task '${gated.id}' sets gated: true — authored plans may contain only unattended factory implementation, never an external owner, verifier, validator or approval gate; set gated: false and author the work as an implementable task`
    : undefined
}

/**
 * Load a validated plan, throwing the first issue when the plan would not
 * publish (with the count of the remaining issues).
 */
export async function loadPlan(planDir: string): Promise<Plan> {
  // Reading/recovering an older contract must not require that it is already implementation-ready.
  const { plan, issues } = await validatePlan(planDir)
  if (!plan) {
    throw new PlanError(
      issues.length > 1 ? `${issues[0]} (+${issues.length - 1} more issue(s))` : issues[0],
    )
  }
  return plan
}

/** Task parsing result retaining all detected authoring issues alongside any recoverable packet. */
interface TaskResult {
  task?: Task
  issues: string[]
}

async function parseTask(path: string, name: string): Promise<TaskResult> {
  const where = (message: string) => `${name}: ${message}`
  const text = await readFile(path, "utf8")
  const match = frontmatterDocumentPattern.exec(text)
  if (!match) {
    return { issues: [where("missing YAML frontmatter")] }
  }
  let meta: Record<string, unknown>
  try {
    meta = parseMetadata(match[1])
  } catch (error) {
    return {
      issues: [where(`frontmatter is not valid YAML: ${(error as Error).message}`)],
    }
  }
  const fileMatch = FILE_PATTERN.exec(name)
  if (!fileMatch) {
    return { issues: [where("task filename must be WWSS-task-id.md")] }
  }

  const metadata = validateTaskMetadata(meta, fileMatch, where)
  const body = match[2]
  const bodyValidation = validateTaskBody(body, where)
  const issues = [...metadata.issues, ...bodyValidation.issues]
  let checks: Task["checks"]
  let setupChecks: Task["setupChecks"]
  try {
    checks = parsePlanChecks(meta.checks, "task")
    setupChecks = parsePlanChecks(meta.setup_checks, "task")
    if (meta.role !== undefined && meta.role !== "developer" && meta.role !== "architect") {
      throw new Error("role must be developer or architect")
    }
  } catch (error) {
    issues.push(where((error as Error).message))
  }
  if (issues.length > 0 || !metadata.fields) {
    return { issues }
  }
  const task: Task = {
    file: name.replace(markdownExtensionPattern, ""),
    ...metadata.fields,
    body,
    doneWhen: bodyValidation.doneWhen,
    ...(checks ? { checks } : {}),
    ...(setupChecks ? { setupChecks } : {}),
    ...(meta.role ? { role: meta.role as Task["role"] } : {}),
  }
  return { task, issues: [] }
}

type TaskMetadataFields = Pick<
  Task,
  "id" | "title" | "workstream" | "kind" | "dependsOn" | "gated" | "touches" | "status" | "mergedAs"
>

function validateTaskMetadata(
  meta: Record<string, unknown>,
  fileMatch: RegExpExecArray,
  where: (message: string) => string,
): { fields?: TaskMetadataFields; issues: string[] } {
  const issues: string[] = []
  const id = meta.id
  if (typeof id !== "string" || id.trim() === "") {
    return { issues: [where("frontmatter needs an id")] }
  }
  const status = normalizeTaskStatus(meta.status)
  const dependsOn = meta.depends_on ?? []
  const touches = meta.touches ?? []
  const mergedAs = typeof meta.merged_as === "string" ? meta.merged_as : ""
  issues.push(...metadataIdentityIssues(meta, id, fileMatch, where))
  issues.push(...metadataStateIssues({ meta, status, dependsOn, touches, mergedAs, where }))
  if (issues.length > 0) {
    return { issues }
  }
  return {
    fields: {
      id,
      title: meta.title as string,
      workstream: meta.workstream as string,
      kind: meta.kind as TaskKind,
      dependsOn: dependsOn as string[],
      gated: meta.gated as boolean,
      touches: touches as string[],
      status: status as TaskStatus,
      mergedAs,
    },
    issues,
  }
}

function metadataIdentityIssues(
  meta: Record<string, unknown>,
  id: string,
  filename: RegExpExecArray,
  where: (message: string) => string,
): string[] {
  const issues: string[] = []
  if (id !== filename[2]) {
    issues.push(where(`filename id '${filename[2]}' does not match frontmatter id '${id}'`))
  }
  if (typeof meta.title !== "string" || meta.title.trim() === "") {
    issues.push(where("frontmatter needs a title"))
  }
  if (typeof meta.workstream !== "string" || !workstreamNumberPattern.test(meta.workstream)) {
    issues.push(where("frontmatter needs a four-digit workstream"))
  }
  if (!KINDS.includes(meta.kind as TaskKind)) {
    issues.push(where("kind must be 'task' or 'chore'"))
  }
  return issues
}

function metadataStateIssues(options: {
  meta: Record<string, unknown>
  status: TaskStatus | undefined
  dependsOn: unknown
  touches: unknown
  mergedAs: string
  where: (message: string) => string
}): string[] {
  const { meta, status, dependsOn, touches, mergedAs, where } = options
  const issues: string[] = []
  if (!status) {
    issues.push(where(`status must be one of ${STATUSES.join(", ")}`))
  }
  if (!Array.isArray(dependsOn) || dependsOn.some((dependency) => typeof dependency !== "string")) {
    issues.push(where("depends_on must be a list of task ids"))
  }
  if (typeof meta.gated !== "boolean") {
    issues.push(where("gated must be a boolean"))
  }
  if (!Array.isArray(touches) || touches.some((touch) => !isRepositoryPath(touch))) {
    issues.push(where("touches must be a list of repository-relative paths"))
  }
  if (status === "done" && mergedAs.trim() === "") {
    issues.push(where("status 'done' requires merged_as to record the landing commit"))
  }
  return issues
}

function isRepositoryPath(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    !isAbsolute(value) &&
    !value.includes("\\") &&
    !value.split("/").includes("..")
  )
}

function validateTaskBody(
  body: string,
  where: (message: string) => string,
): { doneWhen: string; issues: string[] } {
  const issues: string[] = []
  const criteria = [...body.matchAll(/^- \*\*Done when:\*\*(.+)$/gmu)].map((match) =>
    match[1].trim(),
  )
  if (criteria.length === 0) {
    issues.push(where("missing a '- **Done when:**' criterion"))
  }
  if (criteria.length > 1) {
    issues.push(
      where("more than one '- **Done when:**' — a task is one independently failing proof"),
    )
  }
  const doneWhen = criteria[0] ?? ""
  const observable = doneWhen.replace(/\[INV-\d+(?:, ?INV-\d+)*\]/gu, "").trim()
  if (doneWhen && observable.length < MINIMUM_DONE_WHEN_LENGTH) {
    issues.push(where("the Done when does not name an in-repo observation"))
  }
  if (!body.includes("**Steps:**")) {
    issues.push(where("missing ordered '**Steps:**'"))
  }
  return { doneWhen, issues }
}

/**
 * Return Markdown with trusted top-level frontmatter keys replaced or appended.
 * Values are already-serialized YAML scalars; the body is preserved and no file is written.
 * @throws {PlanError} When the text has no opening frontmatter block.
 */
export function withFrontmatter(text: string, updates: Record<string, string>): string {
  const match = frontmatterHeaderPattern.exec(text)
  if (!match) {
    throw new PlanError("missing frontmatter")
  }
  let frontmatter = match[1]
  for (const [key, value] of Object.entries(updates)) {
    const line = `${key}: ${value}`
    const pattern = new RegExp(`^${key}[ \\t]*:.*$`, "mu")
    if (pattern.test(frontmatter)) {
      frontmatter = frontmatter.replace(pattern, line)
    } else {
      frontmatter += `\n${line}`
    }
  }
  return text.replace(match[0], `---\n${frontmatter}\n---\n`)
}
