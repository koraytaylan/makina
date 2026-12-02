/** Read-only admission of a saved run's resume and the execution baseline a readiness proof judges. */
import { join } from "node:path"
import { loadCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { pathPresent } from "./fsPath.ts"
import { revParse } from "./gitRepository.ts"
import { commitTree } from "./gitTree.ts"
import { protectedPlanRecordsDirty } from "./integrationEdits.ts"
import { isolatedCheckout, logCheckoutCleanup } from "./lifecycle.ts"
import { loadPlan } from "./plan.ts"
import { approvedPlanRef, planRecordIntegrityIssues } from "./planRecord.ts"
import {
  admittedIntegrationHead,
  assertBaselineCheckout,
  assertNoGitOperation,
  assertOwnedCheckout,
  assertWorktreeUnregistered,
  type CheckoutPath,
  recoveryCheckoutPaths,
  resumableIntegrationEdits,
  verifyProgress,
} from "./recoverOwnership.ts"
import { recoveryContext, recoveryTree } from "./recoveryTree.ts"
import { forEachSequentially } from "./sequential.ts"
import type { FactoryConfig, Plan } from "./types.ts"

/**
 * What ordinary-resume admission loaded and proved, reusable within one admission pass; callers
 * re-verify (overlay fingerprint or `unchanged()`) before acting on it.
 */
type RunAdmission = {
  /** The base checkout's HEAD when admission ran. */
  base: string
} & ({ checkpoint?: Checkpoint; integration?: undefined; overlay?: undefined } | UnlandedAdmission)

/** Admission of an unlanded saved run, which owns an integration checkout. */
interface UnlandedAdmission {
  checkpoint: Checkpoint
  /** The integration checkout; every pending-task checkout was also proved owned and clean. */
  integration: CheckoutPath
  /** The integration overlay fingerprint (undefined when clean), present only when the checkout existed. */
  overlay?: { value: string | undefined }
}

/**
 * An ephemeral readiness view backed by owned integration history, never
 * published completion; `log` receives each failed cleanup step of the
 * checkout that reads committed integration records.
 */
async function verifiedExecutionBaseline(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  log: (message: string) => void,
): Promise<{ plan: Plan; ref: string; approvalRef: string; unchanged: () => Promise<void> }> {
  const admission = await verifyFactoryRunAdmission(root, plan, config)
  const { base } = admission
  if (!admission.integration) {
    return {
      plan,
      ref: base,
      approvalRef: base,
      unchanged: async () => {
        await assertBaselineCheckout(root, config.baseBranch, base, "during readiness proof")
        if (
          JSON.stringify(await loadCheckpoint(root, plan.slug)) !==
          JSON.stringify(admission.checkpoint)
        ) {
          throw new Error("Execution baseline changed during readiness proof")
        }
      },
    }
  }
  const { checkpoint, integration: checkout } = admission
  const overlay = await integrationOverlay(root, plan, admission)
  const integration = await admittedIntegrationHead(root, checkout, checkpoint.base)
  await verifyProgress(root, plan, checkpoint, { base, integration })
  const approved = approvedPlanRef(checkpoint)
  // Every read below is pinned to the admitted integration OID, never the movable branch name.
  const issues = await planRecordIntegrityIssues(root, checkpoint.planDir, approved, integration)
  // Startup already repairs committed derived-record drift; prove that exact projection without moving a branch.
  let ref: string
  if (issues.length > 0) {
    ref = await projectedExecutionRef(root, plan, checkpoint, integration)
  } else {
    ref = integration
  }
  let integrated: Plan | undefined
  if (issues.length > 0) {
    integrated = undefined
  } else {
    integrated = await loadIntegratedPlan(root, checkout.path, checkpoint.planDir, {
      log,
      integration,
      // An absent checkout has no working records; read the admitted commit's instead.
      fromCommit:
        !(await pathPresent(checkout.path)) || (await protectedPlanRecordsDirty(checkout.path)),
    })
  }
  return {
    plan: executionProgressPlan(plan, checkpoint, integrated),
    ref,
    approvalRef: base,
    unchanged: async () => {
      // Re-load and re-verify everything: this proves nothing changed after admission.
      await assertBaselineCheckout(root, config.baseBranch, base, "during readiness proof")
      if (
        (await admittedIntegrationHead(root, checkout, checkpoint.base)) !== integration ||
        JSON.stringify(await loadCheckpoint(root, plan.slug)) !== JSON.stringify(checkpoint)
      ) {
        throw new Error("Saved execution baseline changed during readiness proof")
      }
      const current = await verifyFactoryRunAdmission(root, plan, config)
      if (!current.integration || (await integrationOverlay(root, plan, current)) !== overlay) {
        throw new Error("Interrupted integration edits changed during readiness proof")
      }
    },
  }
}

/**
 * The admitted integration overlay. An absent integration checkout holds no
 * overlay: resume reattaches it to its plan branch or creates it from the
 * pinned base. A missing checkout Git still registers, or whose branch is
 * checked out elsewhere, is refused; a checkout that appeared after admission
 * is judged afresh.
 */
async function integrationOverlay(
  root: string,
  plan: Plan,
  admission: UnlandedAdmission,
): Promise<string | undefined> {
  const checkout = admission.integration
  if (admission.overlay) {
    return admission.overlay.value
  }
  if (!(await pathPresent(checkout.path))) {
    await assertWorktreeUnregistered(root, checkout)
    return undefined
  }
  return assertOwnedCheckout(
    root,
    checkout,
    resumableIntegrationEdits(plan, admission.checkpoint, checkout),
  )
}

/**
 * Read saved task records from the admitted integration commit when a lost fixer
 * left unauthorized plan-record edits, or when the integration checkout is absent.
 * Read-only admission must judge the committed record, never the dirty overlay
 * that the host will discard under its lock, and pins the read to the OID it
 * admitted rather than the branch.
 */
function loadIntegratedPlan(
  root: string,
  checkout: string,
  planDir: string,
  committed: { integration: string; fromCommit: boolean; log: (message: string) => void },
): Promise<Plan> {
  if (!committed.fromCommit) {
    return loadPlan(join(checkout, planDir))
  }
  return isolatedCheckout(
    root,
    committed.integration,
    (directory) => loadPlan(join(directory, planDir)),
    {
      scope: "integrated plan load",
      onCleanupFailure: logCheckoutCleanup("integrated plan load", committed.log),
    },
  )
}

function executionProgressPlan(plan: Plan, checkpoint: Checkpoint, integrated?: Plan): Plan {
  const records = new Map(integrated?.tasks.map((task) => [task.id, task]))
  const tasks = plan.tasks.map((task) => {
    const progress = checkpoint.tasks[task.id]
    if (progress?.stage !== "done") {
      return task
    }
    const record = records.get(task.id)
    if (integrated && (record?.status !== "done" || record.mergedAs !== progress.landingOid)) {
      throw new Error(`Saved completion for ${task.id} disagrees with integration records`)
    }
    const { landingOid } = progress
    if (landingOid === undefined) {
      throw new Error(`Saved completion for ${task.id} has no landing`)
    }
    return { ...task, status: "done" as const, mergedAs: landingOid }
  })
  return { ...plan, tasks }
}

async function projectedExecutionRef(
  root: string,
  plan: Plan,
  checkpoint: Checkpoint,
  head: string,
): Promise<string> {
  const context = await recoveryContext(root, plan, checkpoint, { base: checkpoint.base })
  const tree = await recoveryTree(
    root,
    { head, label: "the integration head" },
    checkpoint.base,
    context,
  )
  return commitTree(root, tree, [head], "chore: disposable execution-record projection")
}

/**
 * Refuse stale baselines or hijacked checkouts before ordinary resume can mutate saved work.
 * Absent checkouts are tolerated here because the factory reattaches them on resume: the
 * integration checkout to its plan branch, or created from the pinned base when no branch
 * exists, enforcing base ancestry there; callers that read an absent integration checkout
 * judge its branch or the pinned base instead and refuse a stale Git registration.
 * @returns What admission loaded, so the same admission pass need not reload it; callers must
 * re-verify before acting on it.
 */
async function verifyFactoryRunAdmission(
  root: string,
  plan: Plan,
  config: FactoryConfig,
): Promise<RunAdmission> {
  await assertNoGitOperation(root)
  const checkpoint = await loadCheckpoint(root, plan.slug)
  const base = await revParse(root, "HEAD")
  if (!checkpoint || checkpoint.phase === "landed") {
    return { checkpoint, base }
  }
  if (checkpoint.base !== base || checkpoint.baseBranch !== config.baseBranch) {
    throw new Error(
      `Implementation cannot resume safely for ${plan.slug}; repair its saved run first`,
    )
  }
  const { integration, pending } = recoveryCheckoutPaths(root, plan, checkpoint)
  let overlay: UnlandedAdmission["overlay"]
  await forEachSequentially(
    [integration, ...pending.map((entry) => entry.checkout)],
    async (checkout) => {
      if (!(await pathPresent(checkout.path))) {
        return
      }
      const value = await assertOwnedCheckout(
        root,
        checkout,
        resumableIntegrationEdits(plan, checkpoint, checkout),
      )
      // Pending checkouts only prove ownership and cleanliness; only the integration overlay is kept.
      if (checkout === integration) {
        overlay = { value }
      }
    },
  )
  return { checkpoint, base, integration, overlay }
}

export { integrationOverlay, verifiedExecutionBaseline, verifyFactoryRunAdmission }
