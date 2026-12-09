/**
 * Settles a plan branch that changes host configuration as a stop before the final plan gates: the run
 * stops with the refusal as its cause and never fails, so no automatic repair asks a role to take out a
 * change that only a person makes.
 */
import { saveCheckpoint } from "./checkpoint.ts"
import { stoppedReport } from "./factoryReport.ts"
import { runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, FactoryExecutionState } from "./factoryTypes.ts"
import { HostConfigurationRefusedError } from "./hostConfigurationRefusedError.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"

/**
 * Settle a plan branch refused for a change of host configuration as a stop, as a delivery fault is
 * settled: no automatic repair can take it out, because only a person changes host configuration. A
 * stop a person requested meanwhile, and any other error, propagate to the run's own settlement. The
 * checkpoint is saved stopped with the cause, so the next start goes on from the final plan gates.
 */
async function hostConfigurationStopped(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  error: unknown,
): Promise<string> {
  if (!(error instanceof HostConfigurationRefusedError) || (await runStopRequested(deps))) {
    throw error
  }
  const { checkpoint, planBranch } = state
  const cause = error.message
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(`final plan gates not started: ${cause}`)
  reportTaskStage(deps, INTEGRATION_CARD, "stopped", { note: "host configuration" })
  return stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: " before the final plan gates",
    cause,
    kept: "no gate was run and nothing was landed or delivered; every task stays landed, the plan branch and its checkout are kept, and the next start goes on from the final plan gates once the change is out of the plan branch",
    planBranch,
  })
}

export { hostConfigurationStopped }
