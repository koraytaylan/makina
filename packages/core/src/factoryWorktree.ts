import { assertOwnedBranchCheckout } from "./factoryContext.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { pathPresent } from "./fsPath.ts"
import { gitOk, shortOid } from "./git.ts"
import { branchExists, branchHead, isAncestor } from "./gitRepository.ts"
import { serializedWorktree } from "./gitWorktree.ts"

/**
 * Reuse the plan checkout or branch on resume; create them only if absent,
 * always forking from the checkpoint's pinned base OID, never the moving base
 * branch, so review diffs against that base contain only the run's own work.
 * @throws {Error} Before any task or review spend, when the plan branch must be
 * created but the base branch no longer points at the pinned base, or an
 * existing plan branch or attached plan checkout does not descend from that
 * base: landing requires that base, so the run needs stopped-run recovery
 * instead of paying for work that could only fail at landing.
 */
async function registerIntegrationWorktree(
  deps: FactoryDeps,
  planBranch: string,
  integrationWorktree: string,
  base: string,
): Promise<void> {
  const { root, config, log } = deps
  if (await pathPresent(integrationWorktree)) {
    // Only the plan branch may be resumed here; another branch or a detached
    // HEAD would receive landings and integration fixes outside the plan branch.
    await assertOwnedBranchCheckout({
      worktree: integrationWorktree,
      branch: planBranch,
      subject: "integration checkout",
      action: "resume the run",
    })
    // A plan branch rewritten off the pinned base could only fail at landing; refuse it now.
    if (!(await isAncestor(integrationWorktree, base, "HEAD"))) {
      throw new Error(
        `refused: integration checkout ${integrationWorktree} on ${planBranch} does not descend from the run's pinned base ${shortOid(base)}; stopped-run recovery is required before the run can continue`,
      )
    }
    log(`resumed: integration worktree for ${planBranch} already attached`)
    return
  }
  if (await branchExists(root, planBranch)) {
    // A leftover branch that is not built on the pinned base could only fail
    // at landing after every task was paid for; refuse it before any spend.
    if (!(await isAncestor(root, base, planBranch))) {
      throw new Error(
        `refused: existing plan branch ${planBranch} does not descend from the run's pinned base ${shortOid(base)}; stopped-run recovery is required before the run can continue`,
      )
    }
    await serializedWorktree(() =>
      gitOk(root, ["worktree", "add", integrationWorktree, planBranch]),
    )
    log(`resumed: attached integration worktree to existing ${planBranch}`)
    return
  }
  const current = await branchHead(root, config.baseBranch)
  if (current !== base) {
    throw new Error(
      `refused: ${config.baseBranch} moved from the run's saved base ${shortOid(base)} to ${shortOid(current)} before its plan branch ${planBranch} was created; the saved base moved, so stopped-run recovery is required before the run can continue`,
    )
  }
  await serializedWorktree(() =>
    gitOk(root, ["worktree", "add", "-b", planBranch, integrationWorktree, base]),
  )
  log(`registered: ${planBranch} off the pinned ${config.baseBranch} base ${shortOid(base)}`)
}

export { registerIntegrationWorktree }
