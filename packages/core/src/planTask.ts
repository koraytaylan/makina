import { readFile } from "node:fs/promises"
import { errorCode } from "./errorMessage.ts"
import { markdownExtensionPattern, packetFilenamePattern } from "./patterns.ts"
import { parseGateField, proofEntryKeyIssues, unknownKeyIssues } from "./planDocument.ts"
import type { Frontmatter } from "./planFrontmatter.ts"
import { frontmatterFailure, readFrontmatter } from "./planFrontmatter.ts"
import { packetFilenameId } from "./planStatus.ts"
import { validateTaskBody, validateTaskMetadata } from "./planTaskMetadata.ts"
import type { PlanValidationOptions } from "./planValidate.ts"
import { type Gate, isImplementationRole, type Plan, type Task } from "./types.ts"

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
/** Task-packet proof lists parsed as plain gates. */
const TASK_GATE_FIELDS = ["checks", "setup_checks"] as const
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

/** Task parsing result retaining all detected authoring issues alongside any recoverable packet. */
interface TaskResult {
  task?: Task
  issues: string[]
}

async function parseTask(
  path: string,
  name: string,
  authoring: boolean,
  onReadError?: PlanValidationOptions["onReadError"],
): Promise<TaskResult> {
  const where = (message: string) => `${name}: ${message}`
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    onReadError?.(name, error)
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

export { gatedTaskIssue, gatedTaskMessage, parseTask }
