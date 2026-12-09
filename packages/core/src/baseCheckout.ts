/**
 * What the host needs of a person's base checkout before it reads a plan from its working tree: the
 * plan records committed. Every other uncommitted change there is the person's and is never judged,
 * since everything the host builds, it builds in checkouts of its own.
 */
import { countOf } from "./countText.ts"
import { gitOk, LITERAL_PATHSPECS } from "./git.ts"
import { porcelainPaths } from "./gitStatus.ts"
import { PLAN_RECORDS_ROOT } from "./planPaths.ts"

/** The most paths a refusal names before it counts the rest. */
const MAX_NAMED_PATHS = 5

/** `paths` as a refusal names them: the first few by name and the rest counted. */
function namedPaths(paths: readonly string[]): string {
  const named = paths.slice(0, MAX_NAMED_PATHS).join(", ")
  const rest = paths.length - MAX_NAMED_PATHS
  if (rest > 0) {
    return `${named} and ${countOf(rest, "more path")}`
  }
  return named
}

/**
 * Every path under the plan records of the checkout at `root` that holds an uncommitted change:
 * staged, unstaged or untracked, each file listed on its own and no rename folded.
 */
async function uncommittedPlanRecords(root: string): Promise<string[]> {
  const listing = await gitOk(root, [
    LITERAL_PATHSPECS,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
    "--",
    PLAN_RECORDS_ROOT,
  ])
  return porcelainPaths(listing)
}

/**
 * The refusal of a base checkout whose plan records hold an uncommitted change, or undefined. The
 * host reads a plan from that working tree and runs it from the commit, so the two must agree; no
 * other uncommitted change in the checkout is looked at.
 */
async function planRecordsRefusal(root: string): Promise<string | undefined> {
  const paths = await uncommittedPlanRecords(root)
  if (paths.length === 0) {
    return undefined
  }
  return `the plan records under ${PLAN_RECORDS_ROOT} have uncommitted changes in ${root} (${namedPaths(paths)}); commit or discard them, then run the command again`
}

export { MAX_NAMED_PATHS, namedPaths, planRecordsRefusal, uncommittedPlanRecords }
