import { readdir } from "node:fs/promises"
import { basename } from "node:path"
import { architectureIssues, invariantIds, validateInvariantClosure } from "./planArchitecture.ts"
import type { PlanDocument } from "./planDocument.ts"
import { PlanError } from "./planFrontmatter.ts"
import {
  PLAN_ARCHITECTURE_DOCUMENT,
  PLAN_SCOPE_DOCUMENT,
  TASK_PACKETS_DIRECTORY,
} from "./planPaths.ts"
import { validateTaskGrain } from "./planTaskGrain.ts"
import { validateTaskGraph, validateTouchClaims } from "./planTaskGraph.ts"
import type { PlanValidation, PlanValidationOptions } from "./planValidate.ts"
import {
  loadPlanTasks,
  planDirectoryIssue,
  planLayoutIssues,
  readPlanFile,
  requiredDocumentIssues,
  scopeDocument,
  selfDependencyIssues,
  unresolvedPacketLinkIssues,
} from "./planValidate.ts"
import type { Plan } from "./types.ts"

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
  const unsafe = await planLayoutIssues(planDir, options.onReadError)
  if (unsafe.length > 0) {
    return { issues: unsafe }
  }
  const entries = await readdir(planDir).catch((error: NodeJS.ErrnoException) => error)
  if (!Array.isArray(entries)) {
    options.onReadError?.(planDir, entries)
    return { issues: [planDirectoryIssue(planDir, entries)] }
  }
  const issues: string[] = [...requiredDocumentIssues(entries)]
  if (!entries.includes(TASK_PACKETS_DIRECTORY)) {
    issues.push(
      `plan has no ${TASK_PACKETS_DIRECTORY}/ directory — historical monolithic task-list plans are inert records, not executable inputs`,
    )
  }
  const document = (name: string) => {
    if (entries.includes(name)) {
      return readPlanFile(planDir, name, issues, options.onReadError)
    }
  }
  const scope = await document(PLAN_SCOPE_DOCUMENT)
  const planDoc = scopeDocument(scope, authoring)
  issues.push(...planDoc.issues, ...selfDependencyIssues(planDoc.dependsOn, planDir))
  const architectureText = await document(PLAN_ARCHITECTURE_DOCUMENT)
  // An absent or unreadable ARCHITECTURE.md already has its own issue; do not add missing-section noise.
  if (architectureText !== undefined) {
    issues.push(...architectureIssues(architectureText))
  }
  const taskLoad = await loadPlanTasks(planDir, entries.includes(TASK_PACKETS_DIRECTORY), options)
  issues.push(...taskLoad.issues)
  issues.push(...unresolvedPacketLinkIssues(scope ?? "", taskLoad.files))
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

/**
 * Load a structurally valid plan, throwing the first issue when the plan would
 * not publish (with the count of the remaining issues). Authoring-only
 * heuristics are skipped so older approved contracts stay loadable.
 */
async function loadPlan(
  planDir: string,
  onReadError?: PlanValidationOptions["onReadError"],
): Promise<Plan> {
  // Reading/recovering an older contract must not require that it is already implementation-ready.
  const { plan, issues } = await validatePlan(planDir, { authoring: false, onReadError })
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

export { loadPlan, validatePlan }
