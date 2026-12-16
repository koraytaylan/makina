import type { FeedbackRoundRecord } from "./deliveryRecord.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { finalSweepChecks, isNoOpGate } from "./planChecks.ts"
import type { Gate } from "./types.ts"

/** A setup, witness or task check cannot supply the combined-tree proof. */
function hasCombinedTreeProof(gates: readonly Gate[]): boolean {
  return gates.some((gate) => !isNoOpGate(gate.command))
}

/** Whether the configured unattended-run policy requires a substantive final gate. */
function unattendedGateIssue(
  deps: Pick<FactoryDeps, "plan" | "config" | "unattended">,
  round?: FeedbackRoundRecord,
): string | undefined {
  if (!(deps.unattended && deps.config.requireUnattendedIntegrationGate)) {
    return undefined
  }
  if (round?.gated) {
    if (round.combinedTreeProof !== true) {
      return "the kept feedback answer has no recorded combined-tree proof; name the plan to resume its delivery"
    }
    return undefined
  }
  const { gates } = finalSweepChecks(deps.plan, deps.config)
  if (!hasCombinedTreeProof(gates)) {
    return "unattended implementation requires a combined-tree gate; approve a check in PLAN.md or configure an integration gate in factory.toml"
  }
}

/** The verification a successful final sweep actually supplied. */
function verificationResult(planGateCount: number): string {
  if (planGateCount === 0) {
    return "task-only verification (no combined-tree gate ran)"
  }
  return "final plan gates passed on the combined tree"
}

export { hasCombinedTreeProof, unattendedGateIssue, verificationResult }
