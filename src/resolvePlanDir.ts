import { readdir, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { decimalArgumentPattern } from "./patterns.ts"

const PLAN_NUMBER_WIDTH = 4

/**
 * Resolve a path, slug, or decimal number to a canonical plan directory.
 * Refuse the repository root and paths escaping it, including through symlinks.
 * @throws {Error} When no directory matches or the resolved path is outside the checkout.
 */
export async function resolvePlanDir(root: string, arg: string): Promise<string> {
  const direct = resolve(root, arg)
  const directMatch = await tryDirectory(direct)
  if (directMatch) {
    return containedPlan(root, directMatch)
  }
  const planMatch = await tryDirectory(join(root, "docs", "plans", arg))
  if (planMatch) {
    return containedPlan(root, planMatch)
  }
  const numbered = await numberedPlan(root, arg)
  if (numbered) {
    return containedPlan(root, numbered)
  }
  throw new Error(`plan directory not found: '${arg}' (looked for ${direct} and docs/plans/${arg})`)
}

async function containedPlan(root: string, path: string): Promise<string> {
  const [canonicalRoot, canonicalPath] = await Promise.all([realpath(root), realpath(path)])
  const rel = relative(canonicalRoot, canonicalPath)
  if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error(`refused: plan directory must be inside the repository: ${path}`)
  }
  return canonicalPath
}

function tryDirectory(path: string): Promise<string | undefined> {
  return readdir(path).then(
    () => path,
    () => undefined,
  )
}

async function numberedPlan(root: string, arg: string): Promise<string | undefined> {
  if (!decimalArgumentPattern.test(arg)) {
    return
  }
  const plansDir = join(root, "docs", "plans")
  const entries = await readdir(plansDir).catch(() => [])
  const match = entries
    .sort((left, right) => left.localeCompare(right))
    .find(
      (entry) =>
        entry.startsWith(`${arg}-`) || entry.startsWith(`${arg.padStart(PLAN_NUMBER_WIDTH, "0")}-`),
    )
  if (!match) {
    return
  }
  return join(plansDir, match)
}
