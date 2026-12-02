/**
 * In-run correction of failing plan-tier gates. The combined plan tree is what the plan tier
 * judges, and no task's own gates see it, so a failure there is corrected where it shows, by the
 * host's reviewed correction ({@link correctOnce}) with the failing gates in its packets; only an
 * accepted correction stays on the plan branch for the gates to judge again.
 */
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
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
    commitMessage: "fix: correct the plan tree for its failing plan gates",
    architectPacket: (rejection) => planGateCorrectionPacket(packet, rejection),
    reviewPacket: (diff) => planGateCorrectionReviewPacket(packet, diff),
  }
}

/**
 * Correct the plan tree for `failures`, within the run's `gateCorrections` budget, which the
 * checkpoint keeps across resumes and the caller refunds once the tier passes on the corrected tree. A discarded correction's reason reaches the next architect.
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
    checkpoint.planGateCorrections = round
    await saveCheckpoint(deps.root, checkpoint)
    const use = planGateUse(title, packet, `${round}/${budget}`)
    const outcome = await correctOnce({ deps, integrationWorktree, before, use }, rejection)
    if (outcome.corrected) {
      return outcome
    }
    deps.log(`plan gates: correction ${round}/${budget} was discarded: ${outcome.reason}`)
    rejection = outcome.reason
    return REPEAT
  })
}

export { correctPlanGates }
