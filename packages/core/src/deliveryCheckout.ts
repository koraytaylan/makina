/**
 * The plan checkout of a delivered plan. A run that rests in review holds nothing its request
 * lacks: the delivered commit is on the remote and on the local plan branch. A request can stay
 * open for days, so its checkout and build output are removed as soon as the run rests in review,
 * and a feedback round attaches a fresh checkout to the plan branch
 * (`registerIntegrationWorktree`).
 */
import { integrationWorktreePath, loadCheckpoint, planBranchName } from "./checkpoint.ts"
import type { ReviewCheckpoint } from "./deliverySettlement.ts"
import { errorMessage } from "./errorMessage.ts"
import { branchLabel } from "./factoryContext.ts"
import { removePlanCheckout } from "./factoryLanding.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { pathPresent } from "./fsPath.ts"
import { shortOid } from "./git.ts"
import { branchHead, currentBranch, revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"

/**
 * Why the checkout of `checkpoint`'s run is kept, or undefined when the run rests in review and the
 * checkout holds nothing but the delivered commit: it is on the plan branch at that commit, the
 * branch is there too, and nothing in it is uncommitted.
 */
async function keptBecause(
  root: string,
  checkpoint: ReviewCheckpoint,
): Promise<string | undefined> {
  const { delivery, integrationWorktree, planBranch, phase } = checkpoint
  if (phase !== "review" || delivery.round !== undefined) {
    return "its run does not rest in review"
  }
  const delivered = shortOid(delivery.head)
  const branch = await currentBranch(integrationWorktree)
  if (branch !== planBranch) {
    return `it is on ${branchLabel(branch)}, not ${planBranch}`
  }
  const head = await revParse(integrationWorktree, "HEAD")
  const tip = await branchHead(root, planBranch)
  if (head !== delivery.head || tip !== delivery.head) {
    return `${planBranch} is at ${shortOid(tip)} and the checkout at ${shortOid(head)}, not the delivered ${delivered}`
  }
  if (!(await statusClean(integrationWorktree))) {
    return "it has uncommitted changes"
  }
  return undefined
}

/**
 * Remove the plan checkout of a run that rests in review, with its build output, and keep its
 * branch. A checkout that holds anything but the delivered commit is kept and the reason logged.
 * The caller holds the run lock. Nothing here throws: the request is open, so a failure to remove
 * a checkout is logged and never changes how the run ended.
 */
async function releaseDeliveredCheckout(
  deps: Pick<FactoryDeps, "root" | "log" | "plan">,
  checkpoint: ReviewCheckpoint,
): Promise<void> {
  const { root, log, plan } = deps
  const { integrationWorktree } = checkpoint
  try {
    if (!(await pathPresent(integrationWorktree))) {
      return
    }
    const kept = await keptBecause(root, checkpoint)
    if (kept !== undefined) {
      log(`${plan.slug}: the plan checkout ${integrationWorktree} is kept: ${kept}`)
      return
    }
    await removePlanCheckout(deps, integrationWorktree)
    log(
      `${plan.slug}: removed the plan checkout ${integrationWorktree}; ${checkpoint.planBranch} keeps the delivered ${shortOid(checkpoint.delivery.head)}`,
    )
  } catch (error) {
    log(`${plan.slug}: the plan checkout was not removed: ${errorMessage(error)}`)
  }
}

/**
 * Remove the plan checkout of `deps.plan`'s run when the checkpoint saved now rests in review: what
 * a feedback round does once it ended, whatever it came to, since the round attached a checkout
 * and changed the checkpoint it saved. Only the plan's own checkout and branch are judged: a saved
 * run that names any other path or branch is left alone. The caller holds the run lock; nothing
 * here throws.
 */
async function releaseCheckoutInReview(
  deps: Pick<FactoryDeps, "root" | "log" | "plan">,
): Promise<void> {
  const { root, log, plan } = deps
  try {
    const saved = await loadCheckpoint(root, plan.slug)
    if (
      saved?.delivery !== undefined &&
      saved.planBranch === planBranchName(plan.slug) &&
      saved.integrationWorktree === integrationWorktreePath(root, plan.slug)
    ) {
      await releaseDeliveredCheckout(deps, { ...saved, delivery: saved.delivery })
    }
  } catch (error) {
    log(`${plan.slug}: the plan checkout was not looked at: ${errorMessage(error)}`)
  }
}

export { releaseCheckoutInReview, releaseDeliveredCheckout }
