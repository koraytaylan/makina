/** Finds contract changes a task branch carries that no approved revision does. */
import { gitOk } from "./git.ts"
import { inPathTree, planAuthorizationRelPath } from "./planPaths.ts"
import { mapSequentially } from "./sequential.ts"

/** Commits a warning names; a branch with more is counted. */
const MAX_DRIFT_COMMITS = 8
/** Paths a warning names per commit; more are counted. */
const MAX_DRIFT_PATHS = 12
/** A commit as one line: its full name, its short name and its subject. */
const DRIFT_OID_FORMAT = "--format=%H %h %s"

/** The paths outside the plan record `oid` changed, named up to the cap. */
async function changedOutsideRecord(
  worktree: string,
  oid: string,
  planRelPath: string,
): Promise<string> {
  const listing = await gitOk(worktree, ["show", "--format=", "--name-only", "-z", oid])
  const paths = listing.split("\0").filter((path) => path && !inPathTree(path, planRelPath))
  const named = paths.slice(0, MAX_DRIFT_PATHS).join(", ")
  if (paths.length > MAX_DRIFT_PATHS) {
    return `${named} and ${paths.length - MAX_DRIFT_PATHS} more`
  }
  return named || "no file outside the plan record"
}

/**
 * The warning for commits on this branch that changed the plan's authorization record without
 * reaching the plan branch. The host commits an amendment there and merges it here, so such a
 * commit claims an authorization the approved contract does not hold, and the work it carried must
 * not be trusted because its gates pass.
 * @returns The warning, or undefined when the branch carries no such commit.
 */
async function contractDriftWarning(
  worktree: string,
  planBranch: string,
  planRelPath: string,
): Promise<string | undefined> {
  const listing = await gitOk(worktree, [
    "log",
    // A later merge restores the record, so default simplification would prune these very commits.
    "--full-history",
    "--no-merges",
    DRIFT_OID_FORMAT,
    `${planBranch}..HEAD`,
    "--",
    planAuthorizationRelPath(planRelPath),
  ])
  const commits = listing.split("\n").filter(Boolean)
  if (commits.length === 0) {
    return undefined
  }
  const rows = await mapSequentially(commits.slice(0, MAX_DRIFT_COMMITS), async (commit) => {
    const [oid = "", ...label] = commit.split(" ")
    return `- ${label.join(" ")} (changed: ${await changedOutsideRecord(worktree, oid, planRelPath)})`
  })
  const more = commits.length - rows.length
  const omitted = (more > 0 && `\n- and ${more} more`) || ""
  return `# Unapproved contract change on this branch
These commits changed the plan's authorization record, but no approved revision carries that change, so the approved plan record alone is the contract:
${rows.join("\n")}${omitted}
Work they carried is not authorized by that record, however many gates pass on it. Judge each file they changed against the approved contract: anything weaker must be restored and the implementation made to meet the contract, unless a recorded amendment says otherwise.`
}

export { contractDriftWarning }
