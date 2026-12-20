import type { Dirent, Stats } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { asRefusal } from "./errorMessage.ts"
import { isAbsentPathError, unlessAbsent } from "./fsPath.ts"
import { decimalArgumentPattern, planDirectoryPattern } from "./patterns.ts"
import { canonicalPlanNumber, matchesPlanNumber } from "./planNumbers.ts"
import {
  canonicalCheckoutChild,
  PLAN_RECORDS_ROOT,
  planDirPath,
  planRecordDir,
  plansDirPath,
} from "./planPaths.ts"

/**
 * Error codes, beyond proven absence, that show a path built from the raw
 * argument names no directory: free text may be too long for a path or contain
 * a NUL byte. Those are properties of the argument, not of the filesystem, so
 * they still reach the clear "not found" refusal.
 */
const INVALID_ARGUMENT_PATH_CODES: ReadonlySet<string> = new Set([
  "ENAMETOOLONG",
  "ERR_INVALID_ARG_VALUE",
])

/**
 * Whether an error proves a path built from the raw argument names no
 * directory: proven absence or an argument that cannot be a path. Anything
 * else, such as EACCES, EIO or ELOOP, fails closed instead of being reported
 * as a missing plan.
 */
function namesNoDirectory(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return isAbsentPathError(error) || (code !== undefined && INVALID_ARGUMENT_PATH_CODES.has(code))
}

/**
 * Resolve a path, slug, or decimal number to a canonical plan directory.
 * A bare slug prefers its published record. An explicit path wins as written.
 * A number selects only the published `NNNN-slug` directory with the same
 * numeric value, so `1`, `0001` and `00001` are equivalent.
 * Refuse the repository root and paths escaping it, including through symlinks.
 * @throws {Error} When no directory matches, a number names several plans, or
 *   the resolved path is outside the checkout.
 */
async function resolvePlanDir(root: string, arg: string): Promise<string> {
  if (decimalArgumentPattern.test(arg)) {
    const numbered = await numberedPlan(root, arg)
    if (numbered === undefined) {
      throw new Error(
        `plan directory not found: '${arg}' (looked for ${PLAN_RECORDS_ROOT}/${canonicalPlanNumber(arg)}-*)`,
      )
    }
    const canonical = await containedPlan(root, numbered)
    if (basename(canonical) !== basename(numbered)) {
      throw new Error(
        asRefusal(`plan number '${arg}' names ${numbered}, which resolves to ${canonical}`),
      )
    }
    return canonical
  }
  const direct = resolve(root, arg)
  const published = planDirPath(root, arg)
  let first = direct
  let fallback = published
  if (planDirectoryPattern.test(arg)) {
    first = published
    fallback = direct
  }
  const match = (await tryDirectory(first)) ?? (await tryDirectory(fallback))
  if (match) {
    return containedPlan(root, match)
  }
  throw new Error(
    `plan directory not found: '${arg}' (looked for ${direct}, ${planRecordDir(arg)})`,
  )
}

async function containedPlan(root: string, path: string): Promise<string> {
  const child = await canonicalCheckoutChild(root, path)
  if (child === undefined) {
    throw new Error(`refused: plan directory must be inside the repository: ${path}`)
  }
  return child.canonicalPath
}

/**
 * The path when it names a directory (following symlinks), without listing its contents.
 * @throws {Error} A stat failure that does not prove the path names no
 *   directory, such as EACCES or EIO, so an unreadable plan is never "not found".
 */
async function tryDirectory(path: string): Promise<string | undefined> {
  let stats: Stats
  try {
    stats = await stat(path)
  } catch (error) {
    if (namesNoDirectory(error)) {
      return
    }
    throw error
  }
  if (stats.isDirectory()) {
    return path
  }
  return undefined
}

/** Whether a docs/plans entry is a plan directory, following a symlink to one. */
async function isPlanDirectory(plansDir: string, entry: Dirent): Promise<boolean> {
  if (!planDirectoryPattern.test(entry.name)) {
    return false
  }
  if (entry.isSymbolicLink()) {
    return (await tryDirectory(join(plansDir, entry.name))) !== undefined
  }
  return entry.isDirectory()
}

/**
 * The single plan directory whose number equals the decimal `arg`; a missing
 * docs/plans directory holds no plans.
 * @throws {Error} When several plan directories share the number, or when
 *   docs/plans exists but cannot be listed (EACCES, EIO, ...).
 */
async function numberedPlan(root: string, arg: string): Promise<string | undefined> {
  const directory = plansDirPath(root)
  const entries = await unlessAbsent(readdir(directory, { withFileTypes: true }), [])
  const numbered = entries.filter((entry) => matchesPlanNumber(entry.name, arg))
  const flags = await Promise.all(numbered.map((entry) => isPlanDirectory(directory, entry)))
  // Default sort compares UTF-16 code units, which is locale-independent.
  const matches = numbered
    .filter((_, index) => flags[index])
    .map((entry) => entry.name)
    .sort()
  if (matches.length > 1) {
    throw new Error(
      `plan number '${arg}' is ambiguous: ${matches.map((name) => planRecordDir(name)).join(", ")}`,
    )
  }
  if (matches[0] === undefined) {
    return undefined
  }
  return join(directory, matches[0])
}

export { resolvePlanDir }
