import { failedExecution } from "./gateFingerprint.ts"
import { checkedGate, preparationState, preparationViolation } from "./gateGuard.ts"
import type { GateResult, GateRunOptions } from "./gateResult.ts"
import { runGate } from "./gateRun.ts"
import { findSequentially } from "./sequential.ts"
import type { Gate } from "./types.ts"
import { reusableProof, verifiedGate } from "./verifiedGate.ts"

/**
 * Execute ordered gates until the first failure, or with `continueAfterFailure` until the
 * first host-detected violation, so one sweep reports every failing gate; later gates
 * never accept a failed checkout either way.
 */
async function runGates(
  gates: Gate[],
  worktree: string,
  log: (message: string) => void,
  options: GateRunOptions = {},
): Promise<GateResult[]> {
  const { signal, onProgress, rejectCheckoutChanges = false, continueAfterFailure } = options
  const results: GateResult[] = []
  const prepared = new Set<string>()
  // Gate commands can depend on earlier gate effects, so they run in order.
  await findSequentially(gates, async (gate, offset) => {
    signal?.throwIfAborted()
    onProgress?.({ index: offset + 1, total: gates.length, gate })
    const result = await preparedGate(gate, worktree, log, {
      prepared,
      signal,
      rejectCheckoutChanges,
    })
    if (result.reused) {
      log(`gate '${gate.name}': reused host proof for identical inputs`)
    }
    results.push(result)
    if (result.passed || (continueAfterFailure && !result.violation)) {
      return
    }
    return result
  })
  return results
}

/**
 * Prepare and verify one gate. An identical cached host proof executes nothing, so it
 * skips preparation entirely; otherwise setup runs first and the proof key is computed
 * afresh afterwards, because setup may change ignored files that are declared inputs.
 * When every setup command was already prepared earlier in the sweep, nothing ran since
 * the lookup, so its digest is reused rather than hashing the input closure again.
 */
async function preparedGate(
  gate: Gate,
  worktree: string,
  log: (message: string) => void,
  options: { prepared: Set<string>; signal?: AbortSignal; rejectCheckoutChanges: boolean },
): Promise<GateResult> {
  const { prepared, signal, rejectCheckoutChanges } = options
  const proof = { signal, checked: rejectCheckoutChanges }
  const lookup = await reusableProof(gate, worktree, proof)
  if (lookup.proof) {
    return lookup.proof
  }
  const preparationEvidence: string[] = []
  let preparationRan = false
  const setupFailure = await findSequentially(
    gate.setup ?? [],
    async (setup): Promise<GateResult | undefined> => {
      const key = JSON.stringify(setup)
      if (prepared.has(key)) {
        return
      }
      signal?.throwIfAborted()
      preparationRan = true
      const before = await preparationState(worktree)
      const execution = await runGate(setup, worktree, log, signal)
      const violation = preparationViolation(before, await preparationState(worktree))
      if (violation) {
        const message = `Preparation '${setup.name}' changed ${violation}; only ignored dependency/build output is allowed.`
        return failedExecution(execution, message).result
      }
      if (!execution.result.passed) {
        return { ...execution.result, preparation: true }
      }
      prepared.add(key)
      preparationEvidence.push(execution.result.output)
    },
  )
  if (setupFailure) {
    return { ...setupFailure, preparation: true }
  }
  let resultProof: typeof proof | (typeof proof & { precomputedDigest: string }) = proof
  if (!(preparationRan || lookup.digest === undefined)) {
    resultProof = { ...proof, precomputedDigest: lookup.digest }
  }
  const result = await verifiedGate(
    gate,
    worktree,
    () => {
      if (rejectCheckoutChanges) {
        return checkedGate(gate, worktree, log, signal)
      }
      return runGate(gate, worktree, log, signal)
    },
    resultProof,
  )
  if (preparationEvidence.length > 0) {
    return { ...result, output: `${preparationEvidence.join("\n")}\n${result.output}` }
  }
  return result
}

export { runGates }
