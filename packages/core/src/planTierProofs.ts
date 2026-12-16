/** Plan-tier gate proofs a role already recorded on a task's exact checkout, read back without running anything. */
import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import type { GateResult } from "./gateResult.ts"
import { acceptanceChecks, architectTaskChecks, planScopedChecks } from "./planChecks.ts"
import { recordedCandidates } from "./proofCache.ts"
import { sweepInputReader } from "./proofDigest.ts"
import { mapSequentially } from "./sequential.ts"
import type { FactoryConfig, Plan, Task } from "./types.ts"
import { reusableProof } from "./verifiedGate.ts"

/**
 * The passing proofs of the plan-tier gates that an architect requested by
 * name on this checkout through verify, looked up under the same gate shape
 * its catalog bound, so the cache key matches. Nothing executes: a gate with no
 * recorded checked pass for the checkout's current content is left out, and a
 * failure is never cached, so only passes can be returned.
 * @throws When `signal` aborts.
 */
async function recordedPlanTierProofs(
  { plan, task, config }: { plan: Plan; task: Task; config: FactoryConfig },
  worktree: string,
  signal?: AbortSignal,
  precomputedSnapshot?: string,
): Promise<GateResult[]> {
  const planTier = new Set(planScopedChecks(plan, config).map((gate) => gate.name))
  const accepted = new Set(acceptanceChecks(task, config).map((gate) => gate.name))
  signal?.throwIfAborted()
  const catalog = architectTaskChecks(plan, task, config).filter(
    (gate) => planTier.has(gate.name) && !accepted.has(gate.name),
  )
  const gates = await recordedCandidates(catalog, worktree)
  let sharedSnapshot = precomputedSnapshot
  if (sharedSnapshot === undefined && gates.some((gate) => gate.inputs === undefined)) {
    signal?.throwIfAborted()
    sharedSnapshot = await checkoutSnapshot(worktree, signal).catch(() => undefined)
  }
  const { read } = sweepInputReader(worktree, signal)
  const lookups = await mapSequentially(gates, (gate) =>
    reusableProof(gate, worktree, {
      signal,
      checked: true,
      readInputs: read,
      precomputedSnapshot: sharedSnapshot,
    }),
  )
  return lookups
    .map((lookup) => lookup.proof)
    .filter((proof): proof is GateResult => proof !== undefined)
}

export { recordedPlanTierProofs }
