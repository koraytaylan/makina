/** The second run of a failed final plan gate: which failures are run again, and what a second run settles. */
import type { CardGateRows } from "./cardGateAgents.ts"
import { type CheckoutState, checkoutState, sameCheckout } from "./checkoutSnapshot.ts"
import { gateMilestones } from "./factoryReporters.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { verifySweepInputs } from "./gateGuard.ts"
import { type GateResult, gateCommandFailed } from "./gateResult.ts"
import { runGates } from "./gates.ts"
import { formatDuration } from "./progress.ts"
import { mapSequentially } from "./sequential.ts"
import type { Gate } from "./types.ts"

const MILLISECONDS_PER_SECOND = 1000

function confirmationNote(again: GateResult): string {
  if (again.passed) {
    return "This gate failed once and passed when the host ran it again on the same tree."
  }
  if (gateCommandFailed(again)) {
    return "The host ran this gate a second time on the same tree and it failed again."
  }
  if (again.preparation) {
    return "Confirmation was inconclusive because setup failed before the gate could run."
  }
  return "Confirmation was inconclusive. The host could not verify this gate's first failure."
}

/**
 * Run every gate whose own command failed once more on the unchanged tree,
 * unless it ran longer than `gateConfirmSeconds`: a second run of a long gate
 * costs more than the repair a rare unstable failure would start, so its first
 * failure stands. A failure that repeats stands; a gate that passes the second
 * time proved the tree can pass, so it counts as passed and is named as
 * unstable, never silently. Nothing is confirmed on a tree that is no longer the one the pass
 * judged (a host-detected violation, or a refused fix's leftovers), and a
 * refused fix stands even when it left the checkout unchanged. The second
 * attempt determines whether a failure can be corrected. A violation ends
 * confirmation for the entire sweep.
 */
async function confirmFailures(
  deps: FactoryDeps,
  gates: readonly Gate[],
  results: GateResult[],
  checkout: {
    integrationWorktree: string
    pass: CheckoutState | undefined
    inputDigests?: Map<number, string>
    rows?: CardGateRows
  },
): Promise<{ results: GateResult[]; unstable: string[] }> {
  const { integrationWorktree, pass, rows } = checkout
  const unstable: string[] = []
  if (!pass || results.some((result) => result.violation) || !results.some(gateCommandFailed)) {
    return { results, unstable }
  }
  if (!sameCheckout(pass, await checkoutState(integrationWorktree, deps.signal))) {
    return { results, unstable }
  }
  await using notices = gateMilestones(deps.api, deps.invokingSessionID, deps.signal)
  let ranConfirmation = false
  let violation = false
  const confirmed = await mapSequentially(results, async (result, index) => {
    const gate = gates[index]
    if (violation || gate === undefined || !gateCommandFailed(result)) {
      return result
    }
    const limitMs = deps.config.gateConfirmSeconds * MILLISECONDS_PER_SECOND
    if ((result.durationMs ?? 0) > limitMs) {
      deps.log(
        `gate '${gate.name}': failed after ${formatDuration(result.durationMs ?? 0)}, longer than the ${formatDuration(limitMs)} a failed gate is run again within; its failure stands`,
      )
      return {
        ...result,
        output: `${result.output}
The host did not run this gate a second time: it ran longer than the ${formatDuration(limitMs)} a failed gate is confirmed within.`,
      }
    }
    deps.log(`gate '${gate.name}': failed; running it once more to confirm the failure`)
    notices.post(`Final plan gates: '${gate.name}' failed; running it once more to confirm.`, {
      stage: "gate",
    })
    const [again] = (await runGates([gate], integrationWorktree, deps.log, {
      signal: deps.signal,
      onProgress: rows?.progress,
      onRunning: rows?.running,
      onResult: rows?.result,
      readOnlyObservers: true,
      rejectCheckoutChanges: true,
      bypassCache: true,
    })) as [GateResult]
    ranConfirmation = true
    violation = again.violation === true
    if (again.passed) {
      deps.log(
        `gate '${gate.name}': passed when run again on the same tree; its proof is not deterministic`,
      )
      unstable.push(gate.name)
    }
    return {
      ...again,
      output: `${result.output}\nSecond attempt\n${again.output}\n${confirmationNote(again)}`,
    }
  })
  if (ranConfirmation) {
    await verifySweepInputs(gates, confirmed, integrationWorktree, {
      signal: deps.signal,
      onResult: rows?.result,
      inputDigests: checkout.inputDigests,
    })
  }
  return { results: confirmed, unstable }
}

export { confirmFailures }
