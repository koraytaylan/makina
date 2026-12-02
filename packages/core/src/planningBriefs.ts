/** Planning slug and brief validation, the plan names planning batches reserve, and canonical numbering of a batch's plans. */
import { formatPlanNumber, nextPlanNumber } from "./planNumbers.ts"
import type { PlanBrief, PlanningRecord } from "./planningTypes.ts"
import { isPlainRecord } from "./record.ts"

const MAX_SLUG_WORDS = 3
const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u

/** Refuse unsafe names before creating Git refs, directories, or model sessions. */
function validatePlanningSlug(slug: string): void {
  if (!slugPattern.test(slug) || slug.split("-").length > MAX_SLUG_WORDS) {
    throw new Error("planning slug must contain one to three lowercase hyphen-separated words")
  }
}

/**
 * Check one untrusted model-supplied brief's shape, naming the offending plan, so a
 * malformed request fails with a correctable message before any branch or model spend.
 */
function planBrief(raw: unknown, index: number): PlanBrief {
  if (!isPlainRecord(raw)) {
    throw new Error(`plan brief ${index + 1} must be an object with slug, objective and dependsOn`)
  }
  const { slug, objective, dependsOn } = raw
  if (typeof slug !== "string" || !slugPattern.test(slug)) {
    throw new Error(`plan brief ${index + 1}: plan slugs must be lowercase hyphen-separated words`)
  }
  if (typeof objective !== "string" || !objective.trim()) {
    throw new Error(`plan ${slug}: objective must be a nonempty scope`)
  }
  if (!Array.isArray(dependsOn) || dependsOn.some((name) => typeof name !== "string")) {
    throw new Error(`plan ${slug}: dependsOn must be an array of plan names`)
  }
  if (new Set(dependsOn).size !== dependsOn.length) {
    throw new Error(`plan ${slug}: dependsOn must not repeat a dependency`)
  }
  return { slug, objective, dependsOn: dependsOn as string[] }
}

/** A plan name a planning batch reserves, with the batch's branch and approval state. */
interface ReservedPlanName {
  name: string
  branch: string
  approved: boolean
}

/**
 * Every plan name the listed planning batches reserve, approved batches included:
 * retained branches stay listed after approval, so their numbers stay reserved even
 * where the checkout being numbered is not the base branch that received them.
 */
function reservedPlanNames(records: readonly PlanningRecord[]): ReservedPlanName[] {
  return records.flatMap((record) =>
    record.plans.map(
      (plan): ReservedPlanName => ({
        name: plan.slug,
        branch: record.branch,
        approved: record.approvedOid !== undefined,
      }),
    ),
  )
}

/**
 * Validate a proposed multi-plan DAG, then reserve canonical numeric plan names.
 * @param reserved Plan names already holding their numbers (published or reserved
 * by a planning batch); dependencies on them resolve without a brief.
 */
function numberPlanBriefs(input: unknown, reserved: string[]): PlanBrief[] {
  if (!Array.isArray(input)) {
    throw new Error("plans must be an array of plan briefs")
  }
  if (input.length === 0) {
    throw new Error("at least one plan is required")
  }
  const briefs = input.map(planBrief)
  const names = new Set<string>()
  for (const brief of briefs) {
    if (names.has(brief.slug)) {
      throw new Error(`plan ${brief.slug}: plan slugs must be unique`)
    }
    names.add(brief.slug)
  }
  const resolved = new Set(reserved)
  const visiting = new Set<string>()
  const visit = (name: string): void => {
    if (resolved.has(name)) {
      return
    }
    if (visiting.has(name)) {
      throw new Error("cyclic plan dependencies")
    }
    const brief = briefs.find((candidate) => candidate.slug === name)
    if (!brief) {
      throw new Error(`unknown plan dependency: ${name}`)
    }
    visiting.add(name)
    for (const dependency of brief.dependsOn) {
      visit(dependency)
    }
    visiting.delete(name)
    resolved.add(name)
  }
  for (const name of names) {
    visit(name)
  }
  // Format every reserved number before returning, so a batch that would pass the
  // four-digit ceiling is refused before any branch, worktree or record exists.
  const first = Number(nextPlanNumber(reserved))
  const mapping = new Map(
    briefs.map((brief, index) => [brief.slug, `${formatPlanNumber(first + index)}-${brief.slug}`]),
  )
  return briefs.map((brief) => ({
    ...brief,
    slug: mapping.get(brief.slug) ?? brief.slug,
    dependsOn: brief.dependsOn.map((name) => mapping.get(name) ?? name),
  }))
}

export type { ReservedPlanName }
export { numberPlanBriefs, planBrief, reservedPlanNames, validatePlanningSlug }
