/**
 * In-run correction of failing plan-tier gates. The combined plan tree is what the plan tier
 * judges, and no task's own gates see it, so a failure there is corrected where it shows, by the
 * host's reviewed correction ({@link correctOnce}) with the failing gates in its packets; only an
 * accepted correction stays on the plan branch for the gates to judge again. The head each
 * correction starts from is on the checkpoint while it is under way, so a run that ends before
 * the correction is accepted or discarded leaves the next one the commit to return to.
 */
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import {
  clearReturnedCorrection,
  PLAN_GATE_CORRECTION_SUBJECT,
  recordPlanCorrection,
} from "./planCorrectionRecord.ts"
import {
  type CorrectionPacketInput,
  type FailingPlanGate,
  planGateCorrectionPacket,
  planGateCorrectionReviewPacket,
} from "./promptsCorrection.ts"
import {
  type CorrectionOutcome,
  type CorrectionUse,
  correctionStart,
  correctOnce,
} from "./reviewedCorrection.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"

/** The words and packets of one plan gate correction, numbered `round` of the run's budget. */
function planGateUse(title: string, packet: CorrectionPacketInput, round: string): CorrectionUse {
  return {
    title,
    logPrefix: "plan gates",
    subject: "plan gate correction",
    attempt: `correction ${round}`,
    logAction: "corrects the plan tree",
    notice: "an architect corrects the combined plan tree for the failing gates",
    reviewNote: "correction",
    startTree: "the tree the gates judged",
    restartWith: "the same failing gates",
    commitMessage: PLAN_GATE_CORRECTION_SUBJECT,
    architectPacket: (rejection) => planGateCorrectionPacket(packet, rejection),
    reviewPacket: (diff) => planGateCorrectionReviewPacket(packet, diff),
  }
}

/**
 * Correct the plan tree for `failures`, within the run's `gateCorrections` budget, which the
 * checkpoint keeps across resumes and the caller refunds once the tier passes on the corrected
 * tree. A correction is counted once it is judged, so one a stop ended is not. A discarded
 * correction's reason reaches the next architect. The head a correction starts from is saved before
 * its architect starts and cleared once the correction is accepted or the checkout is proven back
 * at that head; a correction that ends any other way leaves the record for the next run.
 * @returns Whether a reviewed correction now stands on the plan branch.
 */
async function correctPlanGates(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  request: { integrationWorktree: string; title: string; failures: readonly FailingPlanGate[] },
): Promise<CorrectionOutcome> {
  const { integrationWorktree, title, failures } = request
  const before = await correctionStart(integrationWorktree, checkpoint.planBranch)
  if ("refused" in before) {
    return { corrected: false, reason: before.refused }
  }
  const packet: CorrectionPacketInput = {
    plan: deps.plan,
    root: integrationWorktree,
    toolCalling: deps.toolCalling,
    failures,
  }
  const budget = deps.config.gateCorrections
  let rejection: string | undefined
  return repeatSequentially(async () => {
    const round = (checkpoint.planGateCorrections ?? 0) + 1
    if (round > budget) {
      return {
        corrected: false as const,
        reason: rejection ?? `the run's ${budget} plan gate corrections are spent`,
      }
    }
    const use = planGateUse(title, packet, `${round}/${budget}`)
    await recordPlanCorrection(deps.root, checkpoint, { kept: before.head })
    const outcome = await correctOnce({ deps, integrationWorktree, before, use }, rejection).catch(
      async (error: unknown) => {
        await clearReturnedCorrection(deps.root, checkpoint, before)
        throw error
      },
    )
    // Accepted, or discarded by a restore the correction verified: the checkout holds nothing unjudged.
    checkpoint.planCorrection = undefined
    checkpoint.planGateCorrections = round
    await saveCheckpoint(deps.root, checkpoint)
    if (outcome.corrected) {
      return outcome
    }
    deps.log(`plan gates: correction ${round}/${budget} was discarded: ${outcome.reason}`)
    rejection = outcome.reason
    return REPEAT
  })
}

export { correctPlanGates }
