/** The second run of a failed final plan gate: which failures are run again, and what a second run settles. */
import type { CardGateRows } from "./cardGateAgents.ts"
import { type CheckoutState, checkoutState, sameCheckout } from "./checkoutSnapshot.ts"
import { gateMilestones } from "./factoryReporters.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { combinedBlockerFingerprint } from "./gateFingerprint.ts"
import { verifySweepInputs } from "./gateGuard.ts"
import { type GateResult, gateCommandFailed } from "./gateResult.ts"
import { runGates } from "./gates.ts"
import { formatDuration } from "./progress.ts"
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

/** Keep the first verdict and its reason in place when the command exceeded the time budget. */
function selectConfirmations(deps: FactoryDeps, gates: readonly Gate[], confirmed: GateResult[]) {
  const limitMs = deps.config.gateConfirmSeconds * MILLISECONDS_PER_SECOND
  return confirmed.flatMap((result, index) => {
    const gate = gates[index]
    if (gate === undefined || !gateCommandFailed(result)) {
      return []
    }
    if ((result.durationMs ?? 0) > limitMs) {
      deps.log(
        `gate '${gate.name}': failed after ${formatDuration(result.durationMs ?? 0)}, longer than the ${formatDuration(limitMs)} a failed gate is run again within; its failure stands`,
      )
      confirmed[index] = {
        ...result,
        output: `${result.output}
The host did not run this gate a second time: it ran longer than the ${formatDuration(limitMs)} a failed gate is confirmed within.`,
      }
      return []
    }
    return [{ gate, index, result }]
  })
}

/** Both attempts reach the report, with their normalized diagnostics kept for automatic repair. */
function confirmationResult(result: GateResult, again: GateResult): GateResult {
  return {
    ...again,
    ...(!again.passed && { repairFingerprint: combinedBlockerFingerprint([result, again]) }),
    output: `${result.output}\nSecond attempt\n${again.output}\n${confirmationNote(again)}`,
  }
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
  const confirmed = [...results]
  const retry = selectConfirmations(deps, gates, confirmed)
  if (retry.length === 0) {
    return { results: confirmed, unstable }
  }
  if (!sameCheckout(pass, await checkoutState(integrationWorktree, deps.signal))) {
    return { results, unstable }
  }
  await using notices = gateMilestones(deps.api, deps.invokingSessionID, deps.signal)
  // One fresh pass shares successful preparation only among these confirmations.
  let announced = 0
  const attempts = await runGates(
    retry.map(({ gate }) => gate),
    integrationWorktree,
    deps.log,
    {
      signal: deps.signal,
      onProgress: (progress) => {
        if (progress.index !== announced) {
          announced = progress.index
          const { name } = progress.gate
          deps.log(`gate '${name}': failed; running it once more to confirm the failure`)
          notices.post(`Plan gates: '${name}' failed; running it once more to confirm.`, {
            stage: "gate",
          })
        }
        rows?.progress(progress)
      },
      onRunning: rows?.running,
      onResult: rows?.result,
      // The fresh comparison just measured this baseline. Each retry still checks its result.
      initialSnapshot: pass.snapshot,
      readOnlyObservers: true,
      rejectCheckoutChanges: true,
      bypassCache: true,
      continueAfterFailure: true,
    },
  )
  // A violation ends the pass early. Leave every unattempted failure in place.
  for (const [position, again] of attempts.entries()) {
    const { gate, result, index } = retry[position]
    if (again.passed) {
      deps.log(
        `gate '${gate.name}': passed when run again on the same tree; its proof is not deterministic`,
      )
      unstable.push(gate.name)
    }
    confirmed[index] = confirmationResult(result, again)
  }
  await verifySweepInputs(gates, confirmed, integrationWorktree, {
    signal: deps.signal,
    onResult: rows?.result,
    inputDigests: checkout.inputDigests,
    initialSnapshot: pass.snapshot,
  })
  return { results: confirmed, unstable }
}

export { confirmFailures }
