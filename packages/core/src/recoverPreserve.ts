/** Preserves a stopped run's interrupted integration edits as unaccepted history under the run lock. */
import { gitOk } from "./git.ts"
import { BRANCH_REF_PREFIX, revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll, commitTree } from "./gitTree.ts"
import {
  integrationEditsFingerprint,
  integrationEditsSnapshot,
  protectedPlanRecordsDirty,
} from "./integrationEdits.ts"
import { uncommittableRefusal } from "./planCorrectionRecord.ts"
import { PLAN_RECORDS_ROOT } from "./planPaths.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { integrationOverlay, verifyFactoryRunAdmission } from "./recoverAdmission.ts"
import { assertBaselineCheckout, type CheckoutPath, verifyProgress } from "./recoverOwnership.ts"
import type { FactoryConfig, Plan } from "./types.ts"

/**
 * Under the factory run lock, commit interrupted integration edits as UNACCEPTED
 * Git history before fresh gates/review; the saved checkpoint is not changed.
 * @throws {Error} A refusal while the checkpoint records a plan gate correction or a gate's approved
 *   fix under way: what the checkout holds may be that work's, which nothing accepted, so it is
 *   never committed.
 */
async function preserveIntegrationEdits(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  log?: (message: string) => void,
): Promise<string | undefined> {
  const admission = await verifyFactoryRunAdmission(root, plan, config)
  if (!admission.integration) {
    return
  }
  const { checkpoint } = admission
  if (checkpoint.planCorrection !== undefined) {
    throw new Error(
      uncommittableRefusal(checkpoint, checkpoint.planCorrection, admission.integration.path),
    )
  }
  await assertBaselineCheckout(
    root,
    config.baseBranch,
    checkpoint.base,
    "before preserving interrupted integration edits",
  )
  const checkout = admission.integration
  const overlay = await integrationOverlay(root, plan, admission)
  if (!overlay) {
    return
  }
  await verifyProgress(root, plan, checkpoint, {
    base: checkpoint.base,
    integration: await revParse(checkout.path, "HEAD"),
  })
  if ((await integrationEditsFingerprint(checkout.path)) !== overlay) {
    throw new Error("Interrupted integration edits changed before preserving")
  }
  if (await discardProtectedPlanEdits(checkout.path)) {
    log?.(
      `Discarded unauthorized plan-record edits in ${checkout.path}; the committed approved record is unchanged`,
    )
  }
  if (await statusClean(checkout.path)) {
    return
  }
  const snapshot = await integrationEditsSnapshot(checkout.path)
  await preserveIntegrationIndex(checkout, snapshot)
  // A staged-only overlay is already complete in the staging commit.
  if (await statusClean(checkout.path)) {
    return revParse(checkout.path, "HEAD")
  }
  await commitAll(checkout.path, "chore: preserve unaccepted interrupted integration edits")
  if (!(await statusClean(checkout.path))) {
    throw new Error(
      "Integration checkout changed while preserving interrupted edits; fresh verification is required",
    )
  }
  return revParse(checkout.path, "HEAD")
}

/** Roles never write approved plan records; discard such overlay edits before preserving the remainder. */
async function discardProtectedPlanEdits(checkout: string): Promise<boolean> {
  if (!(await protectedPlanRecordsDirty(checkout))) {
    return false
  }
  await restorePlanRecord(checkout, PLAN_RECORDS_ROOT)
  return true
}

/** Retain staged-only bytes in ancestry before staging the final working tree; a crash leaves both recoverable. */
async function preserveIntegrationIndex(checkout: CheckoutPath, snapshot: string): Promise<void> {
  const head = await revParse(checkout.path, "HEAD")
  const tree = (await gitOk(checkout.path, ["write-tree"])).trim()
  if (tree === (await revParse(checkout.path, "HEAD^{tree}"))) {
    return
  }
  const staged = await commitTree(
    checkout.path,
    tree,
    [head],
    "chore: preserve unaccepted integration staging",
  )
  if ((await integrationEditsSnapshot(checkout.path)) !== snapshot) {
    throw new Error("Interrupted integration index changed before preserving")
  }
  await gitOk(checkout.path, ["update-ref", `${BRANCH_REF_PREFIX}${checkout.branch}`, staged, head])
}

export { preserveIntegrationEdits }
