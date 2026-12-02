/** A saved task branch's landed dependencies: which it lacks, and the merge of the plan branch that brings them in. */
import type { Checkpoint } from "./checkpointTypes.ts"
import { git } from "./git.ts"
import { mergeBranch } from "./gitMerge.ts"
import { isAncestor } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { noop } from "./noop.ts"
import { inPathTree } from "./planPaths.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { mapSequentially } from "./sequential.ts"
import type { Task } from "./types.ts"

/**
 * The dependencies of `task` that landed but that `revision` of `checkout`, the commit checked out
 * there unless named, does not carry. A branch forked before a dependency landed lacks it, which a
 * repair that adds the dependency edge makes possible; the task's gates would then judge a tree
 * without its prerequisite.
 */
async function landedDependenciesMissing(
  checkout: string,
  task: Pick<Task, "dependsOn">,
  checkpoint: Pick<Checkpoint, "tasks">,
  revision = "HEAD",
): Promise<string[]> {
  const missing = await mapSequentially(task.dependsOn, async (id) => {
    const landing = checkpoint.tasks[id]?.landingOid
    return landing !== undefined && !(await isAncestor(checkout, landing, revision))
  })
  return task.dependsOn.filter((_, index) => missing[index])
}

/** What merging the plan branch into a task checkout needs. */
interface DependencyMerge {
  readonly taskId: string
  /** The settled plan-branch commit to merge. */
  readonly planTip: string
  /** The plan record's repository-relative path, which the host owns and the plan branch decides. */
  readonly planPath: string
}

/**
 * Merge the plan branch into a task checkout. Uncommitted work is committed first, as a task claim
 * commits it, so nothing is lost and the merge cannot refuse it. Plan-record conflicts take the plan
 * branch's record; a conflict in the task's work is abandoned, leaving the checkout as it was.
 * @returns Whether the merge landed, or `conflicted` when the task's work conflicts with the plan branch.
 * @throws {Error} When Git refuses the merge for any reason but a conflict.
 */
async function mergeLandedDependencies(
  checkout: string,
  { taskId, planTip, planPath }: DependencyMerge,
): Promise<"merged" | "conflicted"> {
  if (!(await statusClean(checkout))) {
    await commitAll(checkout, `chore: keep task ${taskId} work before merging its dependencies`)
  }
  const message = `chore: merge landed dependencies into ${taskId}`
  const result = await mergeBranch(checkout, planTip, message)
  if (result.code === 0) {
    return "merged"
  }
  if (result.conflicts.length > 0 && result.conflicts.every((path) => inPathTree(path, planPath))) {
    await restorePlanRecord(checkout, planPath, planTip)
    await commitAll(checkout, message)
    return "merged"
  }
  await git(checkout, ["merge", "--abort"]).catch(noop)
  if (result.conflicts.length > 0) {
    return "conflicted"
  }
  throw new Error(`merging landed dependencies failed: ${result.stderr || result.stdout}`)
}

export { landedDependenciesMissing, mergeLandedDependencies }
