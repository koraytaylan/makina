/**
 * Canonical four-digit plan numbering: formatting, parsing, matching numeric
 * arguments, and allocating the next free number under docs/plans/.
 */
import { readdir } from "node:fs/promises"
import {
  decimalArgumentPattern,
  leadingZerosPattern,
  PLAN_NUMBER_WIDTH,
  planDirectoryPattern,
} from "./patterns.ts"
import { plansDirPath } from "./planPaths.ts"

const DECIMAL_RADIX = 10
/** Largest plan number the canonical fixed-width prefix can express. */
const MAX_PLAN_NUMBER = DECIMAL_RADIX ** PLAN_NUMBER_WIDTH - 1

/**
 * Format a plan number as its canonical zero-padded prefix.
 * @throws {Error} When the number is not a positive integer within {@link MAX_PLAN_NUMBER},
 * so callers refuse before any repository mutation instead of producing a name the
 * plan directory pattern later rejects.
 */
export function formatPlanNumber(value: number): string {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PLAN_NUMBER) {
    throw new Error(`refused: plan number ${value} exceeds ${MAX_PLAN_NUMBER}`)
  }
  return String(value).padStart(PLAN_NUMBER_WIDTH, "0")
}

/** The numeric prefix of a canonical `NNNN-slug` plan name, or undefined when it has none. */
export function parsePlanNumber(name: string): number | undefined {
  const prefix = name.slice(0, PLAN_NUMBER_WIDTH)
  if (!(decimalArgumentPattern.test(prefix) && name[PLAN_NUMBER_WIDTH] === "-")) return undefined
  return Number.parseInt(prefix, DECIMAL_RADIX)
}

/**
 * Existing plan directory names under docs/plans/; a missing directory has none.
 * @throws {Error} For any other read failure, so numbering and collision checks
 * fail closed instead of treating an unreadable directory as empty.
 */
export async function existingPlans(root: string): Promise<string[]> {
  try {
    return (await readdir(plansDirPath(root)))
      .filter((entry) => planDirectoryPattern.test(entry))
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

/**
 * The next free four-digit plan number for a repository.
 * @throws {Error} When the highest existing number leaves no four-digit successor.
 */
export function nextPlanNumber(plans: string[]): string {
  const highest = plans.reduce((max, name) => Math.max(max, parsePlanNumber(name) ?? 0), 0)
  return formatPlanNumber(highest + 1)
}

/** A decimal numeral without leading zeros, padded to the plan-number width: `00004` is `0004`. */
export function canonicalPlanNumber(numeral: string): string {
  return numeral.replace(leadingZerosPattern, "").padStart(PLAN_NUMBER_WIDTH, "0")
}

/**
 * Whether `arg` is a decimal plan number naming the `NNNN-slug` plan `name`,
 * such as `4`, `0004` or `00004` for `0004-add-math`. Non-numeric arguments
 * never match, so a name like `0001-auth` cannot select `0001-auth-core` by prefix.
 */
export function matchesPlanNumber(name: string, arg: string): boolean {
  return decimalArgumentPattern.test(arg) && name.startsWith(`${canonicalPlanNumber(arg)}-`)
}
