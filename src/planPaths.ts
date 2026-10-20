/**
 * Single source for where approved plan records live. Filesystem helpers join
 * onto a checkout root; the repository-relative forms are Git pathspecs and
 * checkpoint fields, which always use `/` separators.
 */
import { realpath } from "node:fs/promises"
import { isAbsolute, join, relative, sep } from "node:path"

/** Repository-relative directory of every approved plan record; roles never write it during execution. */
export const PLAN_RECORDS_ROOT = "docs/plans"
/**
 * Documents every plan record directory must hold, in the canonical review
 * order; task packets under `tasks/` follow them.
 */
export const PLAN_DOCUMENTS: readonly string[] = ["PLAN.md", "ARCHITECTURE.md", "STATUS.md"]
/** File name of the cross-plan completion roll-up board inside {@link PLAN_RECORDS_ROOT}. */
const ROLLUP_FILE = "STATUS.md"
/** Repository-relative path of the cross-plan completion roll-up board. */
export const PLAN_ROLLUP_RECORD = `${PLAN_RECORDS_ROOT}/${ROLLUP_FILE}`

/** Repository-relative directory of one plan's records, as Git pathspecs spell it. */
export function planRecordDir(slug: string): string {
  return `${PLAN_RECORDS_ROOT}/${slug}`
}

/** Absolute directory holding every plan record of a checkout. */
export function plansDirPath(root: string): string {
  return join(root, PLAN_RECORDS_ROOT)
}

/** Absolute record directory of one plan in a checkout. */
export function planDirPath(root: string, slug: string): string {
  return join(plansDirPath(root), slug)
}

/** Absolute path of a checkout's cross-plan completion roll-up board. */
export function rollupPath(root: string): string {
  return join(plansDirPath(root), ROLLUP_FILE)
}

/** A path's canonical form and its `/`-joined position inside a canonical checkout. */
export interface CanonicalCheckoutChild {
  canonicalPath: string
  rel: string
}

/**
 * Canonicalize `path` and place it strictly inside the canonical checkout
 * `root`, following symlinks on both sides so a link cannot smuggle a path
 * outside. The single containment rule shared by every plan-location check.
 * @returns `undefined` for the checkout itself or any path outside it.
 * @throws {Error} When either path cannot be canonicalized (for example, it is missing).
 */
export async function canonicalCheckoutChild(
  root: string,
  path: string,
): Promise<CanonicalCheckoutChild | undefined> {
  const [canonicalRoot, canonicalPath] = await Promise.all([realpath(root), realpath(path)])
  const rel = relative(canonicalRoot, canonicalPath)
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined
  }
  return { canonicalPath, rel: rel.split(sep).join("/") }
}
