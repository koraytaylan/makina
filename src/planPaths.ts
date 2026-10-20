/**
 * Single source for where approved plan records live. Filesystem helpers join
 * onto a checkout root; the repository-relative forms are Git pathspecs and
 * checkpoint fields, which always use `/` separators.
 */
import { join } from "node:path"

/** Repository-relative directory of every approved plan record; roles never write it during execution. */
export const PLAN_RECORDS_ROOT = "docs/plans"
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
