import type { Stats } from "node:fs"
import { lstat, readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { errorCode } from "./errorMessage.ts"
import { markdownFileCandidatePattern } from "./patterns.ts"
import type { PlanDocument } from "./planDocument.ts"
import { emptyPlanDocument, parsePlanText } from "./planDocument.ts"
import {
  PLAN_DOCUMENTS,
  PLAN_SCOPE_DOCUMENT,
  PLAN_STATUS_DOCUMENT,
  TASK_PACKETS_DIRECTORY,
} from "./planPaths.ts"
import { parseTask } from "./planTask.ts"
import { MAX_PLAN_RECORD_BYTES, STATUS_TOO_LARGE } from "./status.ts"
import type { Plan, Task } from "./types.ts"

/** A markdown link from PLAN.md to a packet under `tasks/`, capturing the packet file name. */
const PACKET_LINK_PATTERN = /\]\((?:\.\/)?tasks\/(?<name>[^)\s#]+\.md)\)/gu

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
  /** Admission can distinguish a failed read from a defect in the author's text. */
  onReadError?: (path: string, error: unknown) => void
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
  onReadError?: PlanValidationOptions["onReadError"],
): Promise<string | undefined> {
  try {
    return await readFile(join(planDir, name), "utf8")
  } catch (error) {
    onReadError?.(name, error)
    issues.push(`${name} is unreadable (${errorCode(error)})`)
    return undefined
  }
}

/**
 * Layout issues of the plan directory itself: a root that cannot be inspected
 * is named by its errno (a missing plan is "not found"), while children keep
 * the generic wording so a missing child is never misnamed as the plan.
 */
async function planLayoutIssues(
  planDir: string,
  onReadError?: PlanValidationOptions["onReadError"],
): Promise<string[]> {
  const info = await lstat(planDir).catch((error: NodeJS.ErrnoException) => error)
  if (info instanceof Error) {
    onReadError?.(planDir, info)
    return [planDirectoryIssue(planDir, info)]
  }
  return entryLayoutIssues(planDir, info, onReadError)
}

/** Plans are copied and later restored by the host; links and special files cannot be trusted. */
async function unsafeLayoutIssues(
  path: string,
  onReadError?: PlanValidationOptions["onReadError"],
): Promise<string[]> {
  const info = await lstat(path).catch((error: unknown) => {
    onReadError?.(path, error)
    return errorCode(error)
  })
  if (typeof info === "string") {
    return [`plan path is unavailable: ${path} (${info})`]
  }
  return entryLayoutIssues(path, info, onReadError)
}

/** Refuse a link or special file and recurse into a directory's children. */
async function entryLayoutIssues(
  path: string,
  info: Stats,
  onReadError?: PlanValidationOptions["onReadError"],
): Promise<string[]> {
  if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) {
    return [`plan contains a symlink or special file: ${path}`]
  }
  if (!info.isDirectory()) {
    if (basename(path) === PLAN_STATUS_DOCUMENT && info.size > MAX_PLAN_RECORD_BYTES) {
      return [STATUS_TOO_LARGE]
    }
    return []
  }
  const children = await readdir(path).catch((error: unknown) => {
    onReadError?.(path, error)
    return errorCode(error)
  })
  if (!Array.isArray(children)) {
    return [`plan directory at ${path} is unreadable (${children})`]
  }
  return (
    await Promise.all(children.map((child) => unsafeLayoutIssues(join(path, child), onReadError)))
  ).flat()
}

function requiredDocumentIssues(entries: string[]): string[] {
  return PLAN_DOCUMENTS.filter((document) => !entries.includes(document)).map(
    (document) => `plan is missing ${document}`,
  )
}

/**
 * Issues for each `tasks/<name>.md` link in PLAN.md that names no packet file: a plan that lists a
 * task it never wrote would otherwise read as complete while its work is absent.
 */
function unresolvedPacketLinkIssues(planText: string, packetFiles: readonly string[]): string[] {
  const packets = new Set(packetFiles)
  const issues: string[] = []
  for (const [, name] of planText.matchAll(PACKET_LINK_PATTERN)) {
    if (name !== undefined && !packets.has(name)) {
      issues.push(`PLAN.md links ${TASK_PACKETS_DIRECTORY}/${name}, which is not a task packet`)
    }
  }
  return [...new Set(issues)]
}

async function loadPlanTasks(
  planDir: string,
  hasTaskDirectory: boolean,
  { authoring = true, onReadError }: PlanValidationOptions,
): Promise<{ tasks: Task[]; issues: string[]; files: string[] }> {
  if (!hasTaskDirectory) {
    return { tasks: [], issues: [], files: [] }
  }
  const taskDir = join(planDir, TASK_PACKETS_DIRECTORY)
  const entries = await readdir(taskDir).catch((error: unknown) => {
    onReadError?.(taskDir, error)
    return errorCode(error)
  })
  if (!Array.isArray(entries)) {
    return {
      tasks: [],
      issues: [`${TASK_PACKETS_DIRECTORY}/ is unreadable (${entries})`],
      files: [],
    }
  }
  const files = entries
    .filter((name) => markdownFileCandidatePattern.test(name))
    // Code-unit order, never locale collation: plan.tasks drives scheduling and listings on every host.
    .sort()
  const results = await Promise.all(
    files.map((name) => parseTask(join(taskDir, name), name, authoring, onReadError)),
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
  return { tasks, issues, files }
}

export type { PlanValidation, PlanValidationOptions }
export {
  loadPlanTasks,
  planDirectoryIssue,
  planLayoutIssues,
  readPlanFile,
  requiredDocumentIssues,
  scopeDocument,
  selfDependencyIssues,
  unresolvedPacketLinkIssues,
}
