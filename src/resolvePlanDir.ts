import type { Dirent, Stats } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import {
  decimalArgumentPattern,
  leadingZerosPattern,
  PLAN_NUMBER_WIDTH,
  planDirectoryPattern,
} from "./patterns.ts"
import {
  canonicalCheckoutChild,
  PLAN_RECORDS_ROOT,
  planDirPath,
  planRecordDir,
  plansDirPath,
} from "./planPaths.ts"

/** Error codes that prove a path is absent: it, or a parent position, does not exist as a directory. */
const ABSENT_PATH_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR"])

/**
 * Error codes that prove a path built from the raw argument names no directory.
 * Beyond absence, free text may be too long for a path or contain a NUL byte;
 * those are properties of the argument, not of the filesystem, so they still
 * reach the clear "not found" refusal. Anything else, such as EACCES, EIO or
 * ELOOP, fails closed instead of being reported as a missing plan.
 */
const NO_DIRECTORY_CODES: ReadonlySet<string> = new Set([
  ...ABSENT_PATH_CODES,
  "ENAMETOOLONG",
  "ERR_INVALID_ARG_VALUE",
])

/** Whether a filesystem error's code is one of `codes`. */
function hasCode(error: unknown, codes: ReadonlySet<string>): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code !== undefined && codes.has(code)
}

/**
 * Resolve a path, slug, or decimal number to a canonical plan directory.
 * A number matches the `NNNN-slug` plan directory under docs/plans with the
 * same numeric value, so `1`, `0001` and `00001` are equivalent.
 * Refuse the repository root and paths escaping it, including through symlinks.
 * @throws {Error} When no directory matches, a number names several plans, or
 *   the resolved path is outside the checkout.
 */
export async function resolvePlanDir(root: string, arg: string): Promise<string> {
  const direct = resolve(root, arg)
  const directMatch = await tryDirectory(direct)
  if (directMatch) {
    return containedPlan(root, directMatch)
  }
  const planMatch = await tryDirectory(planDirPath(root, arg))
  if (planMatch) {
    return containedPlan(root, planMatch)
  }
  const decimal = decimalArgumentPattern.test(arg)
  const numbered = decimal ? await numberedPlan(root, arg) : undefined
  if (numbered) {
    return containedPlan(root, numbered)
  }
  const numberedLookup = decimal ? `, ${PLAN_RECORDS_ROOT}/${planNumber(arg)}-*` : ""
  throw new Error(
    `plan directory not found: '${arg}' (looked for ${direct}, ${planRecordDir(arg)}${numberedLookup})`,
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
    if (hasCode(error, NO_DIRECTORY_CODES)) {
      return
    }
    throw error
  }
  return stats.isDirectory() ? path : undefined
}

/** A decimal numeral without leading zeros, padded to the plan-number width. */
function planNumber(numeral: string): string {
  return numeral.replace(leadingZerosPattern, "").padStart(PLAN_NUMBER_WIDTH, "0")
}

/** Whether a docs/plans entry is a plan directory, following a symlink to one. */
async function planDirectory(plansDir: string, entry: Dirent): Promise<boolean> {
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
  const wanted = planNumber(arg)
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if (hasCode(error, ABSENT_PATH_CODES)) {
      return []
    }
    throw error
  })
  const numbered = entries.filter(
    (entry) => planNumber(entry.name.slice(0, PLAN_NUMBER_WIDTH)) === wanted,
  )
  const flags = await Promise.all(numbered.map((entry) => planDirectory(directory, entry)))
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
  return matches[0] === undefined ? undefined : join(directory, matches[0])
}
