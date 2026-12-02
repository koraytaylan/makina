/** Proves a saved run's checkouts owned, reattaches lost ones when recovering, and builds each recovered tree. */
import { integrationCheckout } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { pathPresent } from "./fsPath.ts"
import { gitOk } from "./git.ts"
import { branchExists, branchHead, revParse } from "./gitRepository.ts"
import { serializedWorktree } from "./gitWorktree.ts"
import {
  admittedIntegrationHead,
  assertOwnedCheckout,
  assertWorktreeUnregistered,
  type CheckoutPath,
  type RecoveryCheckout,
  recoveryCheckoutPaths,
  resumableIntegrationEdits,
  verifyProgress,
} from "./recoverOwnership.ts"
import { recoveryContext, recoveryTree } from "./recoveryTree.ts"
import { committedTaskLanding } from "./repair.ts"
import { forEachSequentially, mapSequentially } from "./sequential.ts"
import type { Plan } from "./types.ts"

/**
 * Prove ownership of every saved checkout and build its recovered tree. In
 * "verify" mode a resumable integration overlay is pinned and a missing
 * checkout is judged from its preserved branch (a missing integration branch
 * from the pinned base); in "recover" mode the overlay refuses recovery and a
 * missing checkout is reattached to its branch, the integration checkout
 * being created from the pinned base when its branch is gone too. A pending
 * task whose committed landing verifies is returned in `adopted` and judged
 * as landed rather than as a checkout to advance; every reattachment or branch
 * creation is described, in order, in `actions`.
 */
async function recoveryCheckouts(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  options: { base: string; mode: "verify" | "recover" },
): Promise<{
  checkouts: RecoveryCheckout[]
  overlay?: string
  adopted: Map<string, string>
  actions: string[]
}> {
  const { base, mode } = options
  const { integration, pending } = recoveryCheckoutPaths(root, plan, checkpoint)
  const {
    head: integrationHead,
    overlay,
    actions,
  } = await ownedIntegration(root, plan, checkpoint, mode)
  await verifyProgress(root, plan, checkpoint, { base, integration: integrationHead })
  const heads = [{ ...integration, head: integrationHead }]
  const adopted = new Map<string, string>()
  await forEachSequentially(pending, async ({ task, checkout }) => {
    // A done record committed before its checkpoint save (the landing crash window) is
    // adopted when verified rather than restarted or skipped; an unverifiable one fails closed.
    const landing = await committedTaskLanding(
      {
        worktree: root,
        checkpoint,
        planDir: checkpoint.planDir,
        head: integrationHead,
        judge: "recover",
      },
      task,
    )
    if (landing !== undefined) {
      adopted.set(task.id, landing)
      return
    }
    const head = await pendingCheckoutHead(root, checkout, mode, actions)
    if (head !== undefined) {
      heads.push({ ...checkout, head })
    }
  })
  const context = await recoveryContext(root, plan, checkpoint, { base, adopted })
  const checkouts = await mapSequentially(
    heads,
    async (checkout): Promise<RecoveryCheckout> => ({
      ...checkout,
      tree: await recoveryTree(
        root,
        { head: checkout.head, label: `checkout ${checkout.branch} (${checkout.path})` },
        base,
        context,
      ),
    }),
  )
  return { checkouts, overlay, adopted, actions }
}

/**
 * Prove the integration checkout's ownership and return the head recovery
 * judges with its resumable overlay. An absent checkout that Git no longer
 * registers is judged from its plan branch, or from the pinned base when that
 * branch is gone; "recover" mode reattaches it to the branch, or creates the
 * branch there, under the held run lock before judging it like any checkout.
 * @returns The judged head, its resumable overlay, and descriptions of any reattachment or branch creation.
 * @throws {Error} When the checkout is foreign, stale-registered, or holds an overlay recovery would discard.
 */
async function ownedIntegration(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  mode: "verify" | "recover",
): Promise<{ head: string; overlay?: string; actions: string[] }> {
  const integration = integrationCheckout(root, plan.slug)
  const actions: string[] = []
  if (!(await pathPresent(integration.path))) {
    if (mode === "verify") {
      return { head: await admittedIntegrationHead(root, integration, checkpoint.base), actions }
    }
    await assertWorktreeUnregistered(root, integration)
    // The run lock is held, so no factory run registers this plan's worktrees concurrently.
    const reattach = await branchExists(root, integration.branch)
    let args: string[]
    if (reattach) {
      args = ["worktree", "add", integration.path, integration.branch]
    } else {
      args = ["worktree", "add", "-b", integration.branch, integration.path, checkpoint.base]
    }
    await serializedWorktree(() => gitOk(root, args))
    let choice2: string
    if (reattach) {
      choice2 = `reattached ${integration.path} to ${integration.branch}`
    } else {
      choice2 = `created ${integration.branch} at ${checkpoint.base} for ${integration.path}`
    }
    actions.push(choice2)
  }
  const overlay = await assertOwnedCheckout(
    root,
    integration,
    resumableIntegrationEdits(plan, checkpoint, integration),
  )
  if (overlay !== undefined && mode === "recover") {
    throw new Error(
      `refused: ${integration.path} holds resumable interrupted integration edits; resume implementation to preserve them before recovery`,
    )
  }
  return { head: await revParse(integration.path, "HEAD"), overlay, actions }
}

/**
 * Resolve a pending task checkout's preserved head. A worktree lost in a crash
 * window is judged from (or, when recovering, reattached to) its owned branch;
 * without a branch there is no preserved work and the factory restarts the task.
 * @param actions Receives a description of the reattachment, when one is made.
 */
async function pendingCheckoutHead(
  root: string,
  checkout: CheckoutPath,
  mode: "verify" | "recover",
  actions: string[],
): Promise<string | undefined> {
  if (!(await pathPresent(checkout.path))) {
    await assertWorktreeUnregistered(root, checkout)
    if (!(await branchExists(root, checkout.branch))) {
      return
    }
    if (mode === "verify") {
      return branchHead(root, checkout.branch)
    }
    // The run lock is held, so no factory worker registers worktrees for this plan concurrently.
    await serializedWorktree(() => gitOk(root, ["worktree", "add", checkout.path, checkout.branch]))
    actions.push(`reattached ${checkout.path} to ${checkout.branch}`)
  }
  await assertOwnedCheckout(root, checkout)
  return revParse(checkout.path, "HEAD")
}

export { ownedIntegration, recoveryCheckouts }
