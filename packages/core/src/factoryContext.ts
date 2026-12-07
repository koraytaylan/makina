import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Checkpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { shortOid } from "./git.ts"
import { currentBranch, headAndBranch, isAncestor, revParse } from "./gitRepository.ts"
import { withFrontmatter } from "./planFrontmatter.ts"
import { taskPacketRelPath } from "./planPaths.ts"
import { repairRunPlanRecord } from "./repair.ts"
import type { FactoryConfig, FactoryModels, Plan, Task } from "./types.ts"

/** Name a checkout's branch, or its detached HEAD (an empty branch name), for a refusal. */
function branchLabel(branch: string): string {
  if (branch) {
    return `branch ${branch}`
  }
  return "a detached HEAD"
}

/**
 * Require a host-owned checkout to still be on its owned branch and, given
 * `since`, its HEAD to still descend from that commit, before the host takes
 * HEAD as that branch's work (a commit, a review pin or a landing). Roles with
 * shell authority could otherwise switch branches, detach HEAD or rewrite the
 * branch, so the host would commit, review or land a tree that is not the
 * branch's reviewed history.
 * @returns The verified HEAD commit.
 * @throws {Error} Naming the actual branch or detached HEAD, or the rewritten
 *   history, and the refused `action`; nothing is committed or restored.
 */
async function assertOwnedBranchCheckout(options: {
  worktree: string
  branch: string
  /** What the checkout is, for example "integration checkout". */
  subject: string
  /** What the host refuses to do, for example "commit integration fixes". */
  action: string
  since?: string
}): Promise<string> {
  const { worktree, branch, subject, action, since } = options
  const read = await headAndBranch(worktree)
  const actual = read?.branch ?? (await currentBranch(worktree))
  if (actual !== branch) {
    throw new Error(
      `refused: ${subject} ${worktree} is on ${branchLabel(actual)}, not its owned branch ${branch}; refusing to ${action}; stopped-run recovery is required before the run can continue`,
    )
  }
  const head = read?.head ?? (await revParse(worktree, "HEAD"))
  if (since !== undefined && !(await isAncestor(worktree, since, head))) {
    throw new Error(
      `refused: ${subject} ${worktree} rewrote ${branch}: HEAD ${shortOid(head)} no longer descends from ${shortOid(since)}; refusing to ${action}; stopped-run recovery is required before the run can continue`,
    )
  }
  return head
}

/** Merge frontmatter fields into a task packet in `workdir`; the caller commits the change. */
async function writeTaskStatus(
  workdir: string,
  plan: Plan,
  task: Task,
  updates: Record<string, string>,
): Promise<void> {
  const path = join(workdir, plan.relPath, taskPacketRelPath(task.file))
  const text = await readFile(path, "utf8")
  await writeFile(path, withFrontmatter(text, updates))
}

/**
 * The run's pinned model for one role. factoryAdmission.ts resolves and pins every
 * role model before dispatch, so an absent model is a host invariant breach
 * that fails closed rather than letting the catalog default substitute one.
 * @throws {Error} When the role model was never resolved.
 */
function resolvedRoleModel(config: FactoryConfig, role: keyof FactoryModels): string {
  const model = config.models[role]
  if (!model) {
    throw new Error(
      `refused: the ${role} model was not resolved before dispatch; a role never falls back to a catalog default`,
    )
  }
  return model
}

/** Repair once at a verification boundary; changed documents invalidate earlier acceptance. */
async function repairFactoryPlanRecord(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  worktree: string,
): Promise<boolean> {
  try {
    const repair = await repairRunPlanRecord(worktree, deps.plan, checkpoint)
    if (repair.changes.length === 0) {
      return false
    }
    deps.log(
      `repaired plan record (${repair.changes.join("; ")})${(repair.commit && ` as ${shortOid(repair.commit)}`) || ""}; continuing with fresh verification.`,
    )
    return true
  } catch (error) {
    throw new Error(
      `failed: automatic plan-record repair failed: ${errorMessage(error)} — the plan branch ${checkpoint.planBranch} is preserved`,
      { cause: error },
    )
  }
}

export {
  assertOwnedBranchCheckout,
  branchLabel,
  repairFactoryPlanRecord,
  resolvedRoleModel,
  writeTaskStatus,
}
