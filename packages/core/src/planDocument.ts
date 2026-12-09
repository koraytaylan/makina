import { GATE_KEYS } from "./configGates.ts"
import { errorMessage } from "./errorMessage.ts"
import { parseExecutionChecks } from "./executionParse.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { parsePlanChecks } from "./planChecks.ts"
import type { Frontmatter } from "./planFrontmatter.ts"
import { frontmatterFailure, readFrontmatter } from "./planFrontmatter.ts"
import { PLAN_SCOPE_DOCUMENT } from "./planPaths.ts"
import { normalizePlanStatus } from "./planStatus.ts"
import { isPlainRecord } from "./record.ts"
import { parseToolchains } from "./toolchains.ts"
import {
  type ExecutionCheck,
  type Gate,
  PLAN_STATUSES,
  type Plan,
  type PlanStatus,
} from "./types.ts"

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
/** A plan's own proof declarations, holding only the fields PLAN.md defines. */
type PlanProofs = Pick<Plan, "checks" | "preflightChecks" | "setupChecks" | "executionChecks">

/** Parsed plan-level metadata plus diagnostics; fallback values do not imply validity. */
interface PlanDocument {
  status: PlanStatus
  /** The `depends_on` entries that are plan slugs; {@link PlanDocument.dependencyIssues} says why any other is not. */
  dependsOn: string[]
  /** The refusals of `depends_on`, also listed in `issues`, so a reader can hold the plan back on them. */
  dependencyIssues: string[]
  issues: string[]
  /** Spread into the Plan whole, so a new proof field needs no second copy step. */
  proofs: PlanProofs
  toolchains?: string[]
}

function emptyPlanDocument(issues: string[] = []): PlanDocument {
  return { status: "todo", dependsOn: [], dependencyIssues: [], issues, proofs: {} }
}

/** Whether a `depends_on` entry names a plan directory. */
function isPlanSlug(dep: unknown): dep is string {
  return typeof dep === "string" && planDirectoryPattern.test(dep)
}

/** The refusals of a plan's `depends_on`: a list of plan slugs, each named once. Both checks report independently. */
function dependsOnIssues(dependsOn: unknown): string[] {
  const issues: string[] = []
  if (!(Array.isArray(dependsOn) && dependsOn.every(isPlanSlug))) {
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
  const dependsOn: unknown = meta.depends_on ?? []
  const dependencyIssues = dependsOnIssues(dependsOn)
  issues.push(...dependencyIssues)
  const { toolchains, issues: toolchainRefusals } = parseToolchains(meta.toolchains)
  issues.push(...toolchainRefusals)
  if (authoring) {
    issues.push(...planAuthoringIssues(meta))
  }
  let choice: string[]
  if (Array.isArray(dependsOn)) {
    choice = dependsOn.filter(isPlanSlug)
  } else {
    choice = []
  }
  return {
    status: status ?? "todo",
    dependsOn: choice,
    dependencyIssues,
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

export type { PlanDocument }
export {
  emptyPlanDocument,
  parseGateField,
  parsePlanText,
  planAuthoringIssues,
  proofEntryKeyIssues,
  unknownKeyIssues,
}
