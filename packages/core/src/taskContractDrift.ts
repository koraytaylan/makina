/** Finds contract changes a task branch carries that no approved revision does. */
import { gitOk } from "./git.ts"
import { inPathTree, planAuthorizationRelPath } from "./planPaths.ts"
import { planRecordChanges } from "./planRecord.ts"
import { mapSequentially } from "./sequential.ts"

/** Commits a warning names; a branch with more is counted. */
const MAX_DRIFT_COMMITS = 8
/** Paths a warning names per commit; more are counted. */
const MAX_DRIFT_PATHS = 12
/** A commit as one line: its full name, its short name and its subject. */
const DRIFT_OID_FORMAT = "--format=%H %h %s"

/** The paths outside the plan record that `oid` changed. */
async function changedOutsideRecord(
  worktree: string,
  oid: string,
  planRelPath: string,
): Promise<string[]> {
  const listing = await gitOk(worktree, ["show", "--format=", "--name-only", "-z", oid])
  return listing.split("\0").filter((path) => path && !inPathTree(path, planRelPath))
}

/** One warned commit: its short name and subject, and the paths it changed, named up to the cap. */
function driftRow(label: string, paths: readonly string[]): string {
  let named = paths.slice(0, MAX_DRIFT_PATHS).join(", ") || "no file outside the plan record"
  if (paths.length > MAX_DRIFT_PATHS) {
    named = `${named} and ${paths.length - MAX_DRIFT_PATHS} more`
  }
  return `- ${label} (changed: ${named})`
}

/**
 * The warning for commits on this branch that changed the plan's authorization record without
 * reaching the plan branch. The host commits an amendment there and merges it here, so such a
 * commit claims an authorization the approved contract may not hold, and the work it carried must
 * not be trusted because its gates pass. A commit that changed only the plan record is no longer
 * one once the branch's record is the approved one again: a repair commits a record correction on
 * the task's branch and publishes it, so the approved record then carries it under another commit,
 * and a warning would tell a review that an approved requirement is unapproved.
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
  const recordChanges = await planRecordChanges(worktree, planRelPath, planBranch, "HEAD")
  const recordApproved = recordChanges.length === 0
  const candidates = await mapSequentially(commits, async (commit) => {
    const [oid = "", ...label] = commit.split(" ")
    const paths = await changedOutsideRecord(worktree, oid, planRelPath)
    return { label: label.join(" "), paths }
  })
  const drifted = candidates.filter(({ paths }) => !recordApproved || paths.length > 0)
  if (drifted.length === 0) {
    return undefined
  }
  const rows = drifted.slice(0, MAX_DRIFT_COMMITS).map(({ label, paths }) => driftRow(label, paths))
  const more = drifted.length - rows.length
  const omitted = (more > 0 && `\n- and ${more} more`) || ""
  return `# Unapproved contract change on this branch
These commits changed the plan's authorization record on this branch and not through an approved revision, so the approved plan record alone is the contract:
${rows.join("\n")}${omitted}
Work they carried is authorized only where that record authorizes it, however many gates pass on it. Judge each file they changed against the approved contract: anything weaker must be restored and the implementation made to meet the contract, unless a recorded amendment says otherwise.`
}

export { contractDriftWarning }
