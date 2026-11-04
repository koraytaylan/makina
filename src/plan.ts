import type { Stats } from "node:fs"
import { lstat, readdir, readFile } from "node:fs/promises"
import { basename, isAbsolute, join } from "node:path"
import { parse as parseYaml } from "yaml"
import { GATE_KEYS } from "./configGates.ts"
import { errorCode, errorMessage } from "./errorMessage.ts"
import { parseExecutionChecks } from "./executionParse.ts"
import { MERGED_AS_KEY } from "./externalKeys.ts"
import { isLockfile } from "./gitMerge.ts"
import {
  frontmatterHeaderPattern,
  legacyPacketFilenamePattern,
  lineBreakPattern,
  markdownExtensionPattern,
  markdownFileCandidatePattern,
  packetFilenamePattern,
  planDirectoryPattern,
  workstreamNumberPattern,
} from "./patterns.ts"
import { parsePlanChecks } from "./planChecks.ts"
import {
  PLAN_ARCHITECTURE_DOCUMENT,
  PLAN_DOCUMENTS,
  PLAN_SCOPE_DOCUMENT,
  TASK_PACKETS_DIRECTORY,
} from "./planPaths.ts"
import { isPlainRecord } from "./record.ts"
import { dependencyAncestors } from "./taskGraph.ts"
import { parseToolchains } from "./toolchains.ts"
import { canonicalTouch, isExactFileTouch, REPOSITORY_ROOT, touchesOverlap } from "./touchClaims.ts"
import {
  type ExecutionCheck,
  type Gate,
  isImplementationRole,
  isTaskKind,
  PLAN_STATUSES,
  type Plan,
  type PlanStatus,
  TASK_STATUSES,
  type Task,
  type TaskStatus,
} from "./types.ts"

/** A plan document or task packet fails the factory's executable-input contract. */
class PlanError extends Error {}

/**
 * Directory name of a run's integration checkout under `wt/`, beside the task
 * checkouts named by task id; a task may therefore never use this id.
 */
const INTEGRATION_CHECKOUT_NAME = "plan"

const MAX_TASK_STEPS = 6
/** Most files one task may claim; a larger claim is several tasks. */
const MAX_TASK_TOUCHES = 6
/** Longest task body a junior developer can hold in one pass, in UTF-16 code units. */
const MAX_TASK_BODY_CHARACTERS = 8000
const MINIMUM_DONE_WHEN_LENGTH = 8
/** Every frontmatter key the task packet contract defines; anything else is an authoring typo. */
const TASK_KEYS = new Set([
  "id",
  "title",
  "workstream",
  "kind",
  "role",
  "depends_on",
  "gated",
  "touches",
  "status",
  "merged_as",
  "checks",
  "setup_checks",
])
/** Every frontmatter key the PLAN.md contract defines. */
const PLAN_KEYS = new Set([
  "objective",
  "status",
  "depends_on",
  "checks",
  "preflight_checks",
  "setup_checks",
  "execution_checks",
  "toolchains",
])
/** Every key a proof entry (`checks`, `setup_checks`, `preflight_checks`) defines. */
const GATE_KEY_SET = new Set<string>(GATE_KEYS)
/** PLAN.md proof lists parsed as plain gates; `execution_checks` names its own undeclared fields. */
const PLAN_GATE_FIELDS = ["checks", "preflight_checks", "setup_checks"] as const
/** Task-packet proof lists parsed as plain gates. */
const TASK_GATE_FIELDS = ["checks", "setup_checks"] as const
const STATUS_SEPARATOR_PATTERN = /[\s-]+/gu
const INVARIANT_ROW_PATTERN = /^\|\s*(INV-\d+)\s*\|/gmu
const INVARIANT_REFERENCE_PATTERN = /INV-\d+/gu
const INVARIANT_CITATION_PATTERN = /\[INV-\d+(?:, ?INV-\d+)*\]/gu
/** A fence opener: its marker character and run length decide which line may close it. */
const FENCE_OPEN_PATTERN = /^[ \t]*(?<marker>`{3,}|~{3,})/u
/** A fence closer: a bare marker run with nothing but trailing blanks. */
const FENCE_CLOSE_PATTERN = /^[ \t]*(?<marker>`{3,}|~{3,})[ \t]*$/u
const H2_HEADING_PATTERN = /^##(?!#)/u
const STEPS_HEADING_PATTERN = /^(?:[-*][ \t]+)?\*\*Steps:\*\*/mu
const SECTION_BOUNDARY_PATTERN = /^(?:#|(?:[-*][ \t]+)?\*\*[^*\n]+:\*\*)/mu
const NUMBERED_STEP_PATTERN = /^\d+\.\s/gmu
const DONE_WHEN_PATTERN = /^- \*\*Done when:\*\*(.+)$/gmu
/** Rust package proofs; the structural (load) path keeps exactly this historical rule. */
const CARGO_PACKAGE_PROOF_PATTERN = /cargo (?:test|check) -p/gu
/** Independently runnable package/file proofs across the toolchains plans commonly target. */
const PACKAGE_PROOF_PATTERN =
  /\b(?:cargo (?:test|check) -p|go test \.\/|bun test |pytest |(?:npm|pnpm|yarn)\b[^`\n]*?\s(?:--filter|--workspace|-w)\b)/gu
const WORD_CHARACTER_PATTERN = /[\p{L}\p{N}_]/u
const REQUIRED_ARCHITECTURE_SECTIONS = ["Invariants", "State", "Untrusted inputs"]

/**
 * The task id a packet filename carries under the exact `WWSS-task-id.md`
 * contract the loader validates, or `undefined` for any other name.
 */
function packetFilenameId(name: string): string | undefined {
  return legacyPacketFilenamePattern.exec(name)?.groups?.id
}

/** Normalize the common authoring synonym to the factory's canonical status. */
function normalizeTaskStatus(value: unknown): TaskStatus | undefined {
  let status: unknown
  if (value === "planned") {
    status = "todo"
  } else {
    status = value
  }
  if (TASK_STATUSES.includes(status as TaskStatus)) {
    return status as TaskStatus
  }
  return undefined
}

/** Normalize the common authoring synonyms to the factory's canonical plan status. */
function normalizePlanStatus(value: unknown): PlanStatus | undefined {
  if (typeof value !== "string") {
    return undefined
  }
  const key = value.trim().toLowerCase().replace(STATUS_SEPARATOR_PATTERN, "_")
  let status: string
  if (key === "planned" || key === "not_started") {
    status = "todo"
  } else if (key === "done" || key === "complete") {
    status = "completed"
  } else {
    status = key
  }
  if (PLAN_STATUSES.includes(status as PlanStatus)) {
    return status as PlanStatus
  }
  return undefined
}

/** A document's opening YAML frontmatter mapping and the text after its closing delimiter. */
interface Frontmatter {
  meta: Record<string, unknown>
  body: string
}

/**
 * Split a document's opening frontmatter block with the shared delimiter
 * contract (`frontmatterHeaderPattern`) and parse it as a YAML mapping.
 * Strict callers report the thrown error; lenient callers catch it.
 * @returns `undefined` when the document has no opening block.
 * @throws When the block is not valid YAML or is not a mapping.
 */
function readFrontmatter(text: string): Frontmatter | undefined {
  const match = frontmatterHeaderPattern.exec(text)
  if (!match) {
    return undefined
  }
  return {
    meta: parseMetadata(match.groups?.frontmatter ?? ""),
    body: text.slice(match[0].length),
  }
}

/**
 * Describe a {@link readFrontmatter} failure: only a YAML parser error is
 * reported as invalid YAML, while valid YAML that is not a mapping (an empty or
 * comment-only block, a list) keeps its own message.
 */
function frontmatterFailure(error: unknown): string {
  if (error instanceof PlanError) {
    return errorMessage(error)
  }
  return `frontmatter is not valid YAML: ${errorMessage(error)}`
}

/** A plan's own proof declarations, holding only the fields PLAN.md defines. */
type PlanProofs = Pick<Plan, "checks" | "preflightChecks" | "setupChecks" | "executionChecks">

/** Parsed plan-level metadata plus diagnostics; fallback values do not imply validity. */
interface PlanDocument {
  status: PlanStatus
  dependsOn: string[]
  issues: string[]
  /** Spread into the Plan whole, so a new proof field needs no second copy step. */
  proofs: PlanProofs
  toolchains?: string[]
}

function emptyPlanDocument(issues: string[] = []): PlanDocument {
  return { status: "todo", dependsOn: [], issues, proofs: {} }
}

/** The refusals of a plan's `depends_on`: a list of plan slugs, each named once. Both checks report independently. */
function dependsOnIssues(dependsOn: unknown): string[] {
  const issues: string[] = []
  if (
    !Array.isArray(dependsOn) ||
    dependsOn.some((dep) => typeof dep !== "string" || !planDirectoryPattern.test(dep))
  ) {
    issues.push(`${PLAN_SCOPE_DOCUMENT}: depends_on must be a list of plan slugs`)
  }
  if (Array.isArray(dependsOn) && new Set(dependsOn).size !== dependsOn.length) {
    issues.push(`${PLAN_SCOPE_DOCUMENT}: depends_on contains duplicate plan slugs`)
  }
  return issues
}

function parsePlanText(text: string, authoring: boolean): PlanDocument {
  let document: Frontmatter | undefined
  try {
    document = readFrontmatter(text)
  } catch (error) {
    return emptyPlanDocument([`${PLAN_SCOPE_DOCUMENT}: ${frontmatterFailure(error)}`])
  }
  if (!document) {
    let choice2: string[]
    if (authoring) {
      choice2 = [`${PLAN_SCOPE_DOCUMENT}: missing YAML frontmatter`]
    } else {
      choice2 = []
    }
    return emptyPlanDocument(choice2)
  }
  const { meta } = document
  const issues: string[] = []
  const proofs = parseDocumentChecks(meta, issues)
  let status: "failed" | "todo" | "in_progress" | "completed" | undefined
  if (meta.status === undefined) {
    status = "todo"
  } else {
    status = normalizePlanStatus(meta.status)
  }
  if (!status) {
    issues.push(`${PLAN_SCOPE_DOCUMENT}: status must be one of ${PLAN_STATUSES.join(", ")}`)
  }
  const dependsOn = meta.depends_on ?? []
  issues.push(...dependsOnIssues(dependsOn))
  const { toolchains, issues: toolchainRefusals } = parseToolchains(meta.toolchains)
  issues.push(...toolchainRefusals)
  if (authoring) {
    issues.push(...planAuthoringIssues(meta))
  }
  let choice: string[]
  if (Array.isArray(dependsOn)) {
    choice = dependsOn as string[]
  } else {
    choice = []
  }
  return {
    status: status ?? "todo",
    dependsOn: choice,
    issues,
    proofs,
    toolchains,
  }
}

/**
 * Authoring-only PLAN.md frontmatter refusals: a new plan must state its
 * objective and may use only known keys, so older approved contracts stay loadable.
 */
function planAuthoringIssues(meta: Record<string, unknown>): string[] {
  const issues = [
    ...unknownKeyIssues(meta, PLAN_KEYS),
    ...proofEntryKeyIssues(meta, PLAN_GATE_FIELDS),
  ].map((issue) => `${PLAN_SCOPE_DOCUMENT}: ${issue}`)
  if (typeof meta.objective !== "string" || meta.objective.trim() === "") {
    issues.push(`${PLAN_SCOPE_DOCUMENT}: objective must be a non-empty string`)
  }
  if (meta.toolchains === undefined) {
    issues.push(
      `${PLAN_SCOPE_DOCUMENT}: toolchains must list every program the plan's checks and roles run from a shell (cargo, git, node, ...), discovered while authoring; roles' sandboxed shells keep only these`,
    )
  }
  return issues
}

/**
 * Parse one proof field, recording its own error so it cannot hide another field's issue.
 * A message that already names the field is kept verbatim; any other is prefixed with it.
 */
function parseProofField<T>(
  field: string,
  parse: () => T | undefined,
  report: (message: string) => void,
): T | undefined {
  try {
    return parse()
  } catch (error) {
    const message = errorMessage(error)
    let choice3: string
    if (message.startsWith(field)) {
      choice3 = message
    } else {
      choice3 = `${field}: ${message}`
    }
    report(choice3)
    return undefined
  }
}

/** Parse the gate list in `meta[field]` through {@link parseProofField}, naming the field once. */
function parseGateField(
  meta: Record<string, unknown>,
  field: string,
  scope: "task" | "integration",
  report: (message: string) => void,
): ReturnType<typeof parsePlanChecks> {
  return parseProofField(field, () => parsePlanChecks(meta[field], scope, field), report)
}

function parseDocumentChecks(meta: Record<string, unknown>, issues: string[]): PlanProofs {
  const report = (message: string) => issues.push(`${PLAN_SCOPE_DOCUMENT}: ${message}`)
  const checks = parseGateField(meta, "checks", "integration", report)
  const preflightChecks = parseGateField(meta, "preflight_checks", "integration", report)
  const setupChecks = parseGateField(meta, "setup_checks", "task", report)
  const executionChecks = parseProofField(
    "execution_checks",
    () => parseExecutionChecks(meta.execution_checks),
    report,
  )
  let choice4: Partial<{ checks: Gate[] }>
  if (checks) {
    choice4 = { checks }
  } else {
    choice4 = {}
  }
  let choice5: Partial<{ preflightChecks: Gate[] }>
  if (preflightChecks) {
    choice5 = { preflightChecks }
  } else {
    choice5 = {}
  }
  let choice6: Partial<{ setupChecks: Gate[] }>
  if (setupChecks) {
    choice6 = { setupChecks }
  } else {
    choice6 = {}
  }
  let choice7: Partial<{ executionChecks: ExecutionCheck[] }>
  if (executionChecks) {
    choice7 = { executionChecks }
  } else {
    choice7 = {}
  }
  return {
    ...choice4,
    ...choice5,
    ...choice6,
    ...choice7,
  }
}

/**
 * Report keys outside a document's contract; a typo would otherwise silently drop a constraint.
 * @param noun What a key is called in the message, such as `frontmatter key` or `key`.
 */
function unknownKeyIssues(
  meta: Record<string, unknown>,
  allowed: Set<string>,
  noun = "frontmatter key",
): string[] {
  return Object.keys(meta)
    .filter((key) => !allowed.has(key))
    .map(
      (key) =>
        `unknown ${noun} '${key}' (allowed keys: ${[...allowed].join(", ")}) — a misspelled key silently drops its constraint`,
    )
}

/**
 * Report authoring typos inside a proof list's entries: the gate parser reads
 * only its declared fields, so a misspelled `timeout_ms` or `inputs` would
 * otherwise run the proof under the host default timeout or uncached.
 * Malformed lists and entries are left to the gate parser's own issue.
 */
function gateEntryKeyIssues(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.flatMap((entry, index) => {
    if (isPlainRecord(entry)) {
      return unknownKeyIssues(entry, GATE_KEY_SET, "key").map(
        (issue) => `${field}[${index}]: ${issue}`,
      )
    }
    return []
  })
}

/** Authoring-only typo issues for every listed proof field of a document's frontmatter. */
function proofEntryKeyIssues(meta: Record<string, unknown>, fields: readonly string[]): string[] {
  return fields.flatMap((field) => gateEntryKeyIssues(meta[field], field))
}

/** Validation result with a usable plan only when no independent authoring issues remain. */
interface PlanValidation {
  plan?: Plan
  /** Every independent authoring issue, not just the first. */
  issues: string[]
}

/** How strictly `validatePlan` judges authoring heuristics. */
interface PlanValidationOptions {
  /**
   * Apply authoring-time checks (default `true`): a PLAN.md YAML frontmatter
   * block (`parsePlanText`) with a non-empty `objective` (`planAuthoringIssues`); no task may set
   * `gated: true` (the shared `gatedTaskMessage` refusal); unknown PLAN.md and task
   * frontmatter keys and misspelled keys inside proof entries
   * (`proofEntryKeyIssues`); the strict lowercase-hyphenated packet filename id
   * grammar; refusal of the reserved integration-checkout task id
   * (`INTEGRATION_CHECKOUT_NAME`); at least one numbered step under Steps;
   * canonical, glob-aware touch overlap; whole-repository touch claims; and
   * toolchain-neutral compound package proofs (`PACKAGE_PROOF_PATTERN` rather
   * than the Cargo-only pattern). Structural loading of an
   * already-approved record (`loadPlan`) passes `false`, so older contracts
   * remain loadable and repairable.
   */
  authoring?: boolean
}

/** A plan document's text when the directory lists it, read with its issues; undefined when it is absent. */
function optionalPlanDocument(
  planDir: string,
  entries: readonly string[],
  name: string,
  issues: string[],
): Promise<string | undefined> {
  if (!entries.includes(name)) {
    return Promise.resolve(undefined)
  }
  return readPlanFile(planDir, name, issues)
}

/** The refusal for a plan whose depends_on names the plan itself. */
function selfDependencyIssues(dependsOn: readonly string[], planDir: string): string[] {
  if (dependsOn.includes(basename(planDir))) {
    return [`${PLAN_SCOPE_DOCUMENT}: a plan cannot depend on itself`]
  }
  return []
}

/** The parsed scope document, or an empty document when the plan has none. */
function scopeDocument(scope: string | undefined, authoring: boolean): PlanDocument {
  if (scope === undefined) {
    return emptyPlanDocument()
  }
  return parsePlanText(scope, authoring)
}

/**
 * Validate a Makina-style plan directory against the authoring contract and
 * return every independent issue at once — layout, frontmatter, the DAG,
 * architecture declarations, invariant closure, and grain. Unreadable
 * documents are reported as issues rather than thrown. The plan is returned
 * only when it would publish.
 */
async function validatePlan(
  planDir: string,
  options: PlanValidationOptions = {},
): Promise<PlanValidation> {
  const authoring = options.authoring ?? true
  const unsafe = await planLayoutIssues(planDir)
  if (unsafe.length > 0) {
    return { issues: unsafe }
  }
  const entries = await readdir(planDir).catch((error: NodeJS.ErrnoException) => error)
  if (!Array.isArray(entries)) {
    return { issues: [planDirectoryIssue(planDir, entries)] }
  }
  const issues: string[] = [...requiredDocumentIssues(entries)]
  if (!entries.includes(TASK_PACKETS_DIRECTORY)) {
    issues.push(
      `plan has no ${TASK_PACKETS_DIRECTORY}/ directory — historical monolithic task-list plans are inert records, not executable inputs`,
    )
  }
  const scope = await optionalPlanDocument(planDir, entries, PLAN_SCOPE_DOCUMENT, issues)
  const planDoc = scopeDocument(scope, authoring)
  issues.push(...planDoc.issues, ...selfDependencyIssues(planDoc.dependsOn, planDir))
  const architectureText = await optionalPlanDocument(
    planDir,
    entries,
    PLAN_ARCHITECTURE_DOCUMENT,
    issues,
  )
  // An absent or unreadable ARCHITECTURE.md already has its own issue; do not add missing-section noise.
  if (architectureText !== undefined) {
    issues.push(...architectureIssues(architectureText))
  }
  const taskLoad = await loadPlanTasks(planDir, entries.includes(TASK_PACKETS_DIRECTORY), authoring)
  issues.push(...taskLoad.issues)
  const { tasks } = taskLoad
  issues.push(...validateTaskGraph(tasks, authoring))
  // Without a readable ARCHITECTURE.md every citation would read as undeclared noise.
  if (architectureText !== undefined) {
    issues.push(...validateInvariantClosure(tasks, invariantIds(architectureText)))
  }
  issues.push(...validateTaskGrain(tasks, authoring))
  issues.push(...validateTouchClaims(tasks, authoring))
  if (issues.length > 0 || scope === undefined) {
    return { issues }
  }
  // Metadata and scope come from the same bytes; execution readiness is contextual, not parsing.
  return {
    plan: {
      dir: planDir,
      relPath: planDir,
      slug: basename(planDir),
      dependsOn: planDoc.dependsOn,
      status: planDoc.status,
      scope,
      architecture: architectureText ?? "",
      tasks,
      ...planDoc.proofs,
      ...planToolchains(planDoc),
    },
    issues: [],
  }
}

/** The toolchains field a parsed plan carries: present only when PLAN.md declares it. */
function planToolchains(document: PlanDocument): Pick<Plan, "toolchains"> {
  if (document.toolchains === undefined) {
    return {}
  }
  return { toolchains: document.toolchains }
}

function planDirectoryIssue(planDir: string, error: NodeJS.ErrnoException): string {
  if (error.code === "ENOTDIR") {
    return `plan path is not a directory: ${planDir}`
  }
  if (error.code === "ENOENT") {
    return `plan directory not found: ${planDir}`
  }
  return `plan directory at ${planDir} is unreadable (${errorCode(error)})`
}

/** Read one plan document once, turning filesystem failures into an authoring issue. */
async function readPlanFile(
  planDir: string,
  name: string,
  issues: string[],
): Promise<string | undefined> {
  try {
    return await readFile(join(planDir, name), "utf8")
  } catch (error) {
    issues.push(`${name} is unreadable (${errorCode(error)})`)
    return undefined
  }
}

function parseMetadata(text: string): Record<string, unknown> {
  const value: unknown = parseYaml(text)
  if (!isPlainRecord(value)) {
    throw new PlanError("frontmatter must be a mapping")
  }
  return value
}

/**
 * Layout issues of the plan directory itself: a root that cannot be inspected
 * is named by its errno (a missing plan is "not found"), while children keep
 * the generic wording so a missing child is never misnamed as the plan.
 */
async function planLayoutIssues(planDir: string): Promise<string[]> {
  const info = await lstat(planDir).catch((error: NodeJS.ErrnoException) => error)
  if (info instanceof Error) {
    return [planDirectoryIssue(planDir, info)]
  }
  return entryLayoutIssues(planDir, info)
}

/** Plans are copied and later restored by the host; links and special files cannot be trusted. */
async function unsafeLayoutIssues(path: string): Promise<string[]> {
  const info = await lstat(path).catch((error: unknown) => errorCode(error))
  if (typeof info === "string") {
    return [`plan path is unavailable: ${path} (${info})`]
  }
  return entryLayoutIssues(path, info)
}

/** Refuse a link or special file and recurse into a directory's children. */
async function entryLayoutIssues(path: string, info: Stats): Promise<string[]> {
  if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) {
    return [`plan contains a symlink or special file: ${path}`]
  }
  if (!info.isDirectory()) {
    return []
  }
  const children = await readdir(path).catch((error: unknown) => errorCode(error))
  if (!Array.isArray(children)) {
    return [`plan directory at ${path} is unreadable (${children})`]
  }
  return (await Promise.all(children.map((child) => unsafeLayoutIssues(join(path, child))))).flat()
}

function requiredDocumentIssues(entries: string[]): string[] {
  return PLAN_DOCUMENTS.filter((document) => !entries.includes(document)).map(
    (document) => `plan is missing ${document}`,
  )
}

async function loadPlanTasks(
  planDir: string,
  hasTaskDirectory: boolean,
  authoring: boolean,
): Promise<{ tasks: Task[]; issues: string[] }> {
  if (!hasTaskDirectory) {
    return { tasks: [], issues: [] }
  }
  const taskDir = join(planDir, TASK_PACKETS_DIRECTORY)
  const entries = await readdir(taskDir).catch((error: unknown) => errorCode(error))
  if (!Array.isArray(entries)) {
    return { tasks: [], issues: [`${TASK_PACKETS_DIRECTORY}/ is unreadable (${entries})`] }
  }
  const files = entries
    .filter((name) => markdownFileCandidatePattern.test(name))
    // Code-unit order, never locale collation: plan.tasks drives scheduling and listings on every host.
    .sort()
  const results = await Promise.all(
    files.map((name) => parseTask(join(taskDir, name), name, authoring)),
  )
  const tasks: Task[] = []
  let issues: string[]
  if (files.length === 0) {
    issues = ["plan has no task documents"]
  } else {
    issues = []
  }
  const seen = new Set<string>()
  for (const result of results) {
    issues.push(...result.issues)
    if (result.task) {
      if (seen.has(result.task.id)) {
        issues.push(`duplicate task id '${result.task.id}'`)
      }
      seen.add(result.task.id)
      tasks.push(result.task)
    }
  }
  return { tasks, issues }
}

function validateTaskGraph(tasks: Task[], authoring: boolean): string[] {
  const issues: string[] = []
  if (authoring) {
    issues.push(...tasks.filter((task) => task.gated).map(gatedTaskMessage))
  }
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
  issues.push(...dependencyCycleIssues(tasks, byId))
  if (tasks.length > 0 && tasks.every((task) => task.gated)) {
    issues.push(
      "every task is gated — the factory would report Completed without dispatching anything",
    )
  }
  return issues
}

/**
 * Report each dependency cycle once, naming only its members, using a
 * three-color depth-first search over one shared path stack.
 */
function dependencyCycleIssues(tasks: Task[], byId: Map<string, Task>): string[] {
  const issues: string[] = []
  const finished = new Set<string>()
  const path: string[] = []
  const onPath = new Set<string>()
  const visit = (id: string): void => {
    if (finished.has(id)) {
      return
    }
    if (onPath.has(id)) {
      issues.push(`dependency cycle: ${[...path.slice(path.indexOf(id)), id].join(" -> ")}`)
      return
    }
    const task = byId.get(id)
    if (!task) {
      return
    }
    onPath.add(id)
    path.push(id)
    for (const dependency of task.dependsOn) {
      visit(dependency)
    }
    path.pop()
    onPath.delete(id)
    finished.add(id)
  }
  for (const task of tasks) {
    visit(task.id)
  }
  return issues
}

/**
 * Markdown lines outside fenced code blocks, so examples cannot satisfy
 * structural checks. A fence closes only at a bare run of its own marker
 * character at least as long as the opener, so a shorter, mixed or
 * info-string fence inside it stays fenced content. Indentation is tolerated
 * because fences under numbered steps and nested list items are indented.
 */
function proseLines(markdown: string): string[] {
  let opener: string | undefined
  return markdown.split(lineBreakPattern).filter((line) => {
    if (opener === undefined) {
      opener = FENCE_OPEN_PATTERN.exec(line)?.groups?.marker
      return opener === undefined
    }
    const closer = FENCE_CLOSE_PATTERN.exec(line)?.groups?.marker
    if (closer !== undefined && closer[0] === opener[0] && closer.length >= opener.length) {
      opener = undefined
    }
    return false
  })
}

/** Markdown with fenced code removed, so fenced examples neither satisfy nor end structural sections. */
function proseText(markdown: string): string {
  return proseLines(markdown).join("\n")
}

/** The H2 heading's own name, or `undefined` for any other line. */
function h2Name(line: string): string | undefined {
  if (H2_HEADING_PATTERN.test(line)) {
    return line.slice(2).trim()
  }
  return undefined
}

/** Whether an H2 heading names the section, optionally followed by a non-word qualifier. */
function namesSection(heading: string | undefined, section: string): boolean {
  if (heading === undefined || !heading.startsWith(section)) {
    return false
  }
  const next = heading.charAt(section.length)
  return next === "" || !WORD_CHARACTER_PATTERN.test(next)
}

function invariantIds(architecture: string): Set<string> {
  const ids = new Set<string>()
  let inside = false
  for (const line of proseLines(architecture)) {
    const heading = h2Name(line)
    if (heading !== undefined) {
      inside = namesSection(heading, "Invariants")
    } else if (inside) {
      for (const match of line.matchAll(INVARIANT_ROW_PATTERN)) {
        ids.add(match[1])
      }
    }
  }
  return ids
}

function architectureIssues(architecture: string): string[] {
  const headings = proseLines(architecture).map(h2Name)
  return REQUIRED_ARCHITECTURE_SECTIONS.filter(
    (section) => !headings.some((heading) => namesSection(heading, section)),
  ).map((section) => `${PLAN_ARCHITECTURE_DOCUMENT} is missing the '## ${section}' declaration`)
}

function invariantReferences(text: string): string[] {
  return [...text.matchAll(INVARIANT_REFERENCE_PATTERN)].map((match) => match[0])
}

function validateInvariantClosure(tasks: Task[], declared: Set<string>): string[] {
  const issues: string[] = []
  for (const id of declared) {
    if (!tasks.some((task) => invariantReferences(task.doneWhen).includes(id))) {
      issues.push(`invariant '${id}' is declared but no task's Done when proves it`)
    }
  }
  for (const task of tasks) {
    const references = new Set(invariantReferences(task.body))
    for (const reference of references) {
      if (!declared.has(reference)) {
        issues.push(
          `task '${task.id}' cites '${reference}' which ${PLAN_ARCHITECTURE_DOCUMENT} does not declare`,
        )
      }
    }
  }
  return issues
}

/**
 * The text of a task's `**Steps:**` section, up to the next heading or bold
 * section label. Callers pass {@link proseText} so a fenced `# comment` cannot
 * end the section early.
 */
function stepsSection(body: string): string | undefined {
  const start = STEPS_HEADING_PATTERN.exec(body)
  if (!start) {
    return undefined
  }
  const rest = body.slice(start.index + start[0].length)
  const end = rest.search(SECTION_BOUNDARY_PATTERN)
  if (end === -1) {
    return rest
  }
  return rest.slice(0, end)
}

/**
 * The `**Steps:**` section of a task body's prose and its numbered step count,
 * the one count both the ordered-steps contract and the grain limit use;
 * `section` is `undefined` when the packet has no Steps section.
 */
function orderedSteps(prose: string): { section: string | undefined; count: number } {
  const section = stepsSection(prose)
  let choice8: number
  if (section === undefined) {
    choice8 = 0
  } else {
    choice8 = [...section.matchAll(NUMBERED_STEP_PATTERN)].length
  }
  return {
    section,
    count: choice8,
  }
}

/** Whether a canonical claim covers the whole repository or an unanchored tree. */
function isWholeRepositoryClaim(touch: string): boolean {
  const canonical = canonicalTouch(touch)
  return (
    canonical === REPOSITORY_ROOT ||
    canonical === "*" ||
    canonical === "**" ||
    canonical.startsWith("**/")
  )
}

function validateTaskGrain(tasks: Task[], authoring: boolean): string[] {
  return tasks.flatMap((task) => taskGrainIssues(task, authoring))
}

function taskGrainIssues(task: Task, authoring: boolean): string[] {
  const issues: string[] = []
  const numberedSteps = orderedSteps(proseText(task.body)).count
  if (numberedSteps > MAX_TASK_STEPS) {
    issues.push(
      `task '${task.id}' has ${numberedSteps} numbered steps — more than ${MAX_TASK_STEPS} is too coarse; split it`,
    )
  }
  if (task.kind === "chore") {
    return issues
  }
  if (authoring) {
    issues.push(...juniorTaskIssues([task]))
  }
  for (const touch of task.touches) {
    if (touch.includes("/**") || (authoring && isWholeRepositoryClaim(touch))) {
      issues.push(
        `task '${task.id}' claims a '${touch}' glob — a construction task claiming a whole tree has not been cut finely enough`,
      )
    }
  }
  let packageProof: RegExp
  if (authoring) {
    packageProof = PACKAGE_PROOF_PATTERN
  } else {
    packageProof = CARGO_PACKAGE_PROOF_PATTERN
  }
  if ([...task.doneWhen.matchAll(packageProof)].length >= 2) {
    issues.push(
      `task '${task.id}': one Done when naming two independently runnable package proofs — those are two tasks`,
    )
  }
  return issues
}

/**
 * The junior-task bounds that let a developer stay inside one task: a bounded
 * body, a few touches, and each touch naming one exact file (never a glob or a
 * directory). Applied when authoring a plan and again before implementation
 * admission, so tasks that exceed them are split or repaired before any run.
 */
function juniorTaskIssues(tasks: readonly Task[]): string[] {
  return tasks.flatMap((task) => {
    const issues: string[] = []
    if (task.touches.length > MAX_TASK_TOUCHES) {
      issues.push(
        `task '${task.id}' claims ${task.touches.length} touches — more than ${MAX_TASK_TOUCHES} is too broad for one developer; split it`,
      )
    }
    for (const touch of task.touches) {
      if (!isExactFileTouch(touch)) {
        issues.push(
          `task '${task.id}' touch '${touch}' is not one exact file; name each file the task edits`,
        )
      }
    }
    if (task.body.length > MAX_TASK_BODY_CHARACTERS) {
      issues.push(
        `task '${task.id}' body is ${task.body.length} characters — more than ${MAX_TASK_BODY_CHARACTERS} is too much for one developer; split it`,
      )
    }
    return issues
  })
}

/** The first conflicting claim pair, compared exactly (structural) or canonically (authoring). */
function sharedClaim(
  task: Task,
  other: Task,
  authoring: boolean,
): { left: string; right: string } | undefined {
  for (const left of task.touches) {
    for (const right of other.touches) {
      if (!(isLockfile(left) || isLockfile(right))) {
        let conflict: boolean
        if (authoring) {
          conflict = touchesOverlap(canonicalTouch(left), canonicalTouch(right))
        } else {
          conflict = left === right
        }
        if (conflict) {
          return { left, right }
        }
      }
    }
  }
  return undefined
}

/** The refusal for two tasks that claim overlapping mutation paths, or undefined when they share none. */
function sharedClaimIssue(task: Task, other: Task, authoring: boolean): string | undefined {
  const shared = sharedClaim(task, other, authoring)
  if (shared === undefined) {
    return undefined
  }
  let claim: string
  if (canonicalTouch(shared.left) === canonicalTouch(shared.right)) {
    claim = `both claim '${shared.left}'`
  } else {
    claim = `claim overlapping paths '${shared.left}' and '${shared.right}'`
  }
  return `tasks '${task.id}' and '${other.id}' ${claim} — two intern tasks may not list the same non-lockfile mutation path; sequence them with depends_on or split`
}

function validateTouchClaims(tasks: Task[], authoring: boolean): string[] {
  const issues: string[] = []
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const ancestors = new Map(tasks.map((task) => [task.id, dependencyAncestors(task, byId)]))
  for (const [index, task] of tasks.entries()) {
    for (const other of tasks.slice(index + 1)) {
      if (
        !(
          task.kind === "chore" ||
          other.kind === "chore" ||
          ancestors.get(task.id)?.has(other.id) ||
          ancestors.get(other.id)?.has(task.id)
        )
      ) {
        const issue = sharedClaimIssue(task, other, authoring)
        if (issue !== undefined) {
          issues.push(issue)
        }
      }
    }
  }
  return issues
}

/** New authored plans must be unattended factory implementation, never external gates. */
function gatedTaskIssue(plan: Plan): string | undefined {
  const gated = plan.tasks.find((task) => task.gated)
  if (gated) {
    return gatedTaskMessage(gated)
  }
  return undefined
}

/** The authoring refusal for one gated task, shared by `gatedTaskIssue` and authoring validation. */
function gatedTaskMessage(task: Task): string {
  return `task '${task.id}' sets gated: true — authored plans may contain only unattended factory implementation, never an external owner, verifier, validator or approval gate; set gated: false and author the work as an implementable task`
}

/**
 * Load a structurally valid plan, throwing the first issue when the plan would
 * not publish (with the count of the remaining issues). Authoring-only
 * heuristics are skipped so older approved contracts stay loadable.
 */
async function loadPlan(planDir: string): Promise<Plan> {
  // Reading/recovering an older contract must not require that it is already implementation-ready.
  const { plan, issues } = await validatePlan(planDir, { authoring: false })
  if (!plan) {
    let choice9: string
    if (issues.length > 1) {
      choice9 = `${issues[0]} (+${issues.length - 1} more issue(s))`
    } else {
      ;[choice9] = issues
    }
    throw new PlanError(choice9)
  }
  return plan
}

/** Task parsing result retaining all detected authoring issues alongside any recoverable packet. */
interface TaskResult {
  task?: Task
  issues: string[]
}

async function parseTask(path: string, name: string, authoring: boolean): Promise<TaskResult> {
  const where = (message: string) => `${name}: ${message}`
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    return { issues: [where(`task document is unreadable (${errorCode(error)})`)] }
  }
  let document: Frontmatter | undefined
  try {
    document = readFrontmatter(text)
  } catch (error) {
    return { issues: [where(frontmatterFailure(error))] }
  }
  if (!document) {
    return { issues: [where("missing YAML frontmatter")] }
  }
  const { meta, body } = document
  // Every independent issue is collected; only a missing or unparsable header stops early.
  const filenameId = packetFilenameId(name)
  let issues: string[]
  if (filenameId === undefined) {
    issues = [where("task filename must be WWSS-task-id.md")]
  } else {
    issues = []
  }
  // Authoring holds new packets to the strict id grammar; structural loading keeps older names repairable.
  if (authoring && filenameId !== undefined && !packetFilenamePattern.test(name)) {
    issues.push(
      where(
        "task filename id must be lowercase letters and digits in words joined by single hyphens",
      ),
    )
  }
  const metadata = validateTaskMetadata(meta, filenameId, where, authoring)
  const bodyValidation = validateTaskBody(body, where, authoring)
  const { issues: proofIssues, ...proofFields } = parseTaskProofs(meta, where)
  issues.push(...metadata.issues, ...bodyValidation.issues, ...proofIssues)
  if (authoring) {
    issues.push(
      ...[...unknownKeyIssues(meta, TASK_KEYS), ...proofEntryKeyIssues(meta, TASK_GATE_FIELDS)].map(
        where,
      ),
    )
  }
  if (issues.length > 0 || !metadata.fields) {
    return { issues }
  }
  const task: Task = {
    file: name.replace(markdownExtensionPattern, ""),
    ...metadata.fields,
    body,
    doneWhen: bodyValidation.doneWhen,
    ...proofFields,
  }
  return { task, issues: [] }
}

/** Task proofs and role, each validated independently so one bad field cannot hide another. */
function parseTaskProofs(
  meta: Record<string, unknown>,
  where: (message: string) => string,
): Pick<Task, "checks" | "setupChecks" | "role"> & { issues: string[] } {
  const issues: string[] = []
  const report = (message: string) => issues.push(where(message))
  const checks = parseGateField(meta, "checks", "task", report)
  const setupChecks = parseGateField(meta, "setup_checks", "task", report)
  const { role } = meta
  if (role !== undefined && !isImplementationRole(role)) {
    report("role must be developer or architect")
  }
  let choice10: Partial<{ checks: Gate[] }>
  if (checks) {
    choice10 = { checks }
  } else {
    choice10 = {}
  }
  let choice11: Partial<{ setupChecks: Gate[] }>
  if (setupChecks) {
    choice11 = { setupChecks }
  } else {
    choice11 = {}
  }
  let choice12: Partial<{ role: "architect" | "developer" }>
  if (isImplementationRole(role)) {
    choice12 = { role }
  } else {
    choice12 = {}
  }
  return {
    ...choice10,
    ...choice11,
    ...choice12,
    issues,
  }
}

type TaskMetadataFields = Pick<
  Task,
  "id" | "title" | "workstream" | "kind" | "dependsOn" | "gated" | "touches" | "status" | "mergedAs"
>

function validateTaskMetadata(
  meta: Record<string, unknown>,
  filenameId: string | undefined,
  where: (message: string) => string,
  authoring: boolean,
): { fields?: TaskMetadataFields; issues: string[] } {
  let id: string | undefined
  if (typeof meta.id === "string" && meta.id.trim() !== "") {
    ;({ id } = meta)
  } else {
    id = undefined
  }
  const status = normalizeTaskStatus(meta.status)
  const dependsOn = meta.depends_on ?? []
  const touches = meta.touches ?? []
  let mergedAs: string
  if (typeof meta.merged_as === "string") {
    mergedAs = meta.merged_as
  } else {
    mergedAs = ""
  }
  let kind: "task" | "chore" | undefined
  if (isTaskKind(meta.kind)) {
    ;({ kind } = meta)
  } else {
    kind = undefined
  }
  const issues = [
    ...metadataIdentityIssues({ meta, id, filenameId, where, authoring }),
    ...metadataStateIssues({ meta, status, dependsOn, touches, where }),
    ...mergedAsIssues(meta.merged_as, status, where),
  ]
  if (issues.length > 0 || id === undefined || kind === undefined) {
    return { issues }
  }
  return {
    fields: {
      id,
      title: meta.title as string,
      workstream: meta.workstream as string,
      kind,
      dependsOn: dependsOn as string[],
      gated: meta.gated as boolean,
      touches: touches as string[],
      status: status as TaskStatus,
      mergedAs,
    },
    issues,
  }
}

/**
 * Identity issues of one task packet. Authoring refuses the id reserved for the
 * integration checkout, so such a plan never reaches approval or any repository
 * change; structural loading keeps it readable so an older contract stays
 * repairable, and the factory still refuses to run it.
 */
function metadataIdentityIssues(options: {
  meta: Record<string, unknown>
  id: string | undefined
  /** The id the packet filename carries, `undefined` when the name is not packet-shaped. */
  filenameId: string | undefined
  where: (message: string) => string
  authoring: boolean
}): string[] {
  const { meta, id, filenameId, where, authoring } = options
  const issues: string[] = []
  if (meta.id === undefined || meta.id === null) {
    issues.push(where("frontmatter needs an id"))
  } else if (id === undefined) {
    issues.push(where("frontmatter id must be a non-empty string (quote numeric ids)"))
  } else if (filenameId !== undefined && id !== filenameId) {
    issues.push(where(`filename id '${filenameId}' does not match frontmatter id '${id}'`))
  }
  if (authoring && id === INTEGRATION_CHECKOUT_NAME) {
    issues.push(
      where(
        `task id '${INTEGRATION_CHECKOUT_NAME}' is reserved for the run's integration checkout; rename the task`,
      ),
    )
  }
  if (typeof meta.title !== "string" || meta.title.trim() === "") {
    issues.push(where("frontmatter needs a title"))
  }
  // A number is never padded back: the leading zeros the author meant are already lost.
  if (typeof meta.workstream === "number") {
    issues.push(
      where(
        'frontmatter workstream must be a quoted four-digit string such as "0100" (YAML read it as a number)',
      ),
    )
  } else if (
    typeof meta.workstream !== "string" ||
    !workstreamNumberPattern.test(meta.workstream)
  ) {
    issues.push(where('frontmatter needs a four-digit workstream string such as "0100"'))
  }
  if (!isTaskKind(meta.kind)) {
    issues.push(where("kind must be 'task' or 'chore'"))
  }
  return issues
}

function metadataStateIssues(options: {
  meta: Record<string, unknown>
  status: TaskStatus | undefined
  dependsOn: unknown
  touches: unknown
  where: (message: string) => string
}): string[] {
  const { meta, status, dependsOn, touches, where } = options
  const issues: string[] = []
  if (!status) {
    issues.push(where(`status must be one of ${TASK_STATUSES.join(", ")}`))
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
  if (Array.isArray(dependsOn) && new Set(dependsOn).size !== dependsOn.length) {
    issues.push(where("depends_on contains duplicate task ids"))
  }
  return issues
}

/**
 * Validate the landing-commit record. YAML reads an unquoted all-digit or
 * exponent-like OID as a number, so a non-string value is refused rather than
 * coerced away; a bare `merged_as:` (null) still means "not landed".
 */
function mergedAsIssues(
  value: unknown,
  status: TaskStatus | undefined,
  where: (message: string) => string,
): string[] {
  if (value !== undefined && value !== null && typeof value !== "string") {
    return [where("merged_as must be a quoted string (landing commit OID)")]
  }
  if (status === "done" && (typeof value !== "string" || value.trim() === "")) {
    return [where("status 'done' requires merged_as to record the landing commit")]
  }
  return []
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

/**
 * Body issues of one task packet. A Steps section is required in every mode;
 * authoring also requires at least one numbered step in it, while structural
 * loading accepts an older approved packet whose Steps are bulleted so it
 * stays loadable and repairable.
 */
function validateTaskBody(
  body: string,
  where: (message: string) => string,
  authoring: boolean,
): { doneWhen: string; issues: string[] } {
  const issues: string[] = []
  const prose = proseText(body)
  const criteria = [...prose.matchAll(DONE_WHEN_PATTERN)].map((match) => match[1].trim())
  if (criteria.length === 0) {
    issues.push(where("missing a '- **Done when:**' criterion"))
  }
  if (criteria.length > 1) {
    issues.push(
      where("more than one '- **Done when:**' — a task is one independently failing proof"),
    )
  }
  const doneWhen = criteria[0] ?? ""
  const observable = doneWhen.replace(INVARIANT_CITATION_PATTERN, "").trim()
  if (doneWhen && observable.length < MINIMUM_DONE_WHEN_LENGTH) {
    issues.push(where("the Done when does not name an in-repo observation"))
  }
  const steps = orderedSteps(prose)
  if (steps.section === undefined || (authoring && steps.count === 0)) {
    issues.push(where("missing ordered '**Steps:**'"))
  }
  return { doneWhen, issues }
}

/**
 * One top-level frontmatter entry for `key` inside a frontmatter block's text:
 * the key in any YAML spelling (bare, single- or double-quoted) at column 0,
 * plus the value's indented continuation lines (a block scalar, nested mapping
 * or flow continuation), with interior blank lines only before a later indented
 * line, so a multi-line value is one span and the next column-0 key or comment
 * is never part of it. The span starts at a line start and ends at a line end.
 * @param flags RegExp flags; they must include `m` so `^` and `$` anchor lines.
 */
function frontmatterKeyPattern(key: string, flags: string): RegExp {
  const literal = RegExp.escape(key)
  return new RegExp(
    `^(?:"${literal}"|'${literal}'|${literal})[ \\t]*:.*(?:(?:\\r?\\n[ \\t]*)*\\r?\\n[ \\t]+\\S.*)*$`,
    flags,
  )
}

/**
 * Return Markdown with trusted top-level frontmatter keys replaced or appended.
 * Values are already-serialized YAML scalars; every byte outside the updated
 * keys (including `$` sequences in commands) is preserved and no file is written.
 * @throws {PlanError} When the text has no opening frontmatter block.
 */
function withFrontmatter(text: string, updates: Record<string, string>): string {
  const match = frontmatterHeaderPattern.exec(text)
  if (!match) {
    throw new PlanError("missing frontmatter")
  }
  // The opening delimiter decides the line ending, so a CRLF record never gains bare LF lines.
  let eol: "\r\n" | "\n"
  if (match[0].startsWith("---\r\n")) {
    eol = "\r\n"
  } else {
    eol = "\n"
  }
  // An immediately closed block (`---` then `---`) leaves the group unset: its first key opens it.
  let frontmatter = match.groups?.frontmatter
  for (const [key, value] of Object.entries(updates)) {
    const line = `${key}: ${value}`
    // Any YAML spelling of the key, with its whole multi-line value, is replaced by the canonical bare line.
    const pattern = frontmatterKeyPattern(key, "mu")
    if (frontmatter === undefined) {
      frontmatter = line
    } else if (pattern.test(frontmatter)) {
      // A replacer function keeps `$` in the serialized value literal.
      frontmatter = frontmatter.replace(pattern, () => line)
    } else {
      frontmatter = `${frontmatter}${eol}${line}`
    }
  }
  if (frontmatter === undefined) {
    return text
  }
  // Splice by position: String.replace would expand `$&`, `$'` or `$$` inside the block.
  return `---${eol}${frontmatter}${eol}---${eol}${text.slice(match[0].length)}`
}

/**
 * {@link withFrontmatter} for a document that may have no frontmatter block yet:
 * a block-less document first gains an immediately closed block (`---` then
 * `---`) in `eol`, which the first update opens. The single way the host adds
 * a block, so every writer produces the bytes integrity masking expects.
 * @param eol The document's own line ending; a block-less document carries no
 *   delimiter to read it from, so the caller supplies it.
 * @returns The text unchanged when it has no block and there is nothing to add.
 */
function withFrontmatterBlock(
  text: string,
  updates: Record<string, string>,
  eol: "\r\n" | "\n",
): string {
  if (frontmatterHeaderPattern.test(text)) {
    return withFrontmatter(text, updates)
  }
  if (Object.keys(updates).length === 0) {
    return text
  }
  return withFrontmatter(`---${eol}---${eol}${text}`, updates)
}

/**
 * The frontmatter updates recording a task as landed, for {@link withFrontmatter}:
 * `status: done` and its landing commit as a quoted `merged_as` scalar.
 */
function landedTaskUpdates(landingOid: string): Record<string, string> {
  return { status: "done", [MERGED_AS_KEY]: JSON.stringify(landingOid) }
}

export type { Frontmatter }
export {
  frontmatterFailure,
  frontmatterKeyPattern,
  gatedTaskIssue,
  INTEGRATION_CHECKOUT_NAME,
  juniorTaskIssues,
  landedTaskUpdates,
  loadPlan,
  MAX_TASK_BODY_CHARACTERS,
  MAX_TASK_TOUCHES,
  normalizePlanStatus,
  normalizeTaskStatus,
  packetFilenameId,
  readFrontmatter,
  validatePlan,
  withFrontmatter,
  withFrontmatterBlock,
}
