/** The host's own proofs around a repair: saved-run baseline recovery and each target's continuation proof. */
import { verifyDraftRepair } from "./draftRepair.ts"
import { verifyRepairFeasibility } from "./feasibility.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import type { GateRunOptions } from "./gateResult.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { recoverRepairedRun } from "./recover.ts"
import { verifyFactoryRunRecovery } from "./recoverVerify.ts"
import { forEachSequentially } from "./sequential.ts"
import type { SessionApi } from "./sessions.ts"

/** The repair a proof runs for: the invoking root and, for a planning batch, its record. */
interface RepairProofScope {
  readonly root: string
  readonly draft?: PlanningRecord
  readonly modelExists?: ReadinessModelLookup
}

/**
 * Recover every required target's saved run onto the base the repair left, before
 * the review snapshot, so the reviewer judges and the host proves the recovered run.
 * A planning batch has no saved run.
 */
async function recoverRepairBaselines(
  scope: RepairProofScope,
  required: readonly string[],
): Promise<string[]> {
  if (scope.draft) {
    return []
  }
  const reports: string[] = []
  await forEachSequentially(required, async (target) => {
    const report = await recoverRepairedRun(scope.root, target)
    if (report !== undefined) {
      reports.push(report)
    }
  })
  return reports
}

/** Host-owned continuation and feasibility proofs for each target, in order. */
async function verifyRepairTargets(
  scope: RepairProofScope,
  targets: string[],
  {
    signal,
    modelGrammar,
    onProgress,
  }: {
    signal: AbortSignal
    modelGrammar: SessionApi["modelGrammar"]
    onProgress?: GateRunOptions["onProgress"]
  },
): Promise<string[]> {
  // A planning batch has no saved run; its proofs are approval's proofs for the whole batch.
  if (scope.draft) {
    return verifyDraftRepair(scope.draft, scope.root, signal, onProgress)
  }
  const evidence: string[] = []
  await forEachSequentially(targets, async (target) => {
    await verifyFactoryRunRecovery(scope.root, target)
    evidence.push(
      ...(await verifyRepairFeasibility(scope.root, target, {
        signal,
        modelExists: scope.modelExists,
        modelGrammar,
        onProgress,
      })),
    )
  })
  return evidence
}

export { recoverRepairBaselines, verifyRepairTargets }
