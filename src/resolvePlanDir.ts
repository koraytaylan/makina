import type { Dirent } from "node:fs"
import { readdir, realpath, stat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { PLAN_NUMBER_WIDTH } from "./drafts.ts"
import { decimalArgumentPattern, leadingZerosPattern, planDirectoryPattern } from "./patterns.ts"
import { PLAN_RECORDS_ROOT, planDirPath, planRecordDir, plansDirPath } from "./planPaths.ts"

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
  const [canonicalRoot, canonicalPath] = await Promise.all([realpath(root), realpath(path)])
  const rel = relative(canonicalRoot, canonicalPath)
  if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error(`refused: plan directory must be inside the repository: ${path}`)
  }
  return canonicalPath
}

/** The path when it names a directory (following symlinks), without listing its contents. */
function tryDirectory(path: string): Promise<string | undefined> {
  return stat(path).then(
    (stats) => (stats.isDirectory() ? path : undefined),
    () => undefined,
  )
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
 * The single plan directory whose number equals the decimal `arg`.
 * @throws {Error} When several plan directories share the number.
 */
async function numberedPlan(root: string, arg: string): Promise<string | undefined> {
  const directory = plansDirPath(root)
  const wanted = planNumber(arg)
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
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
