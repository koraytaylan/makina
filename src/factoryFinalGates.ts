import type { Checkpoint } from "./checkpointTypes.ts"
import { publishProgress } from "./factoryActivity.ts"
import { repairFactoryPlanRecord } from "./factoryContext.ts"
import { integrationGateReporter } from "./factoryReporters.ts"
import type { FactoryDeps, IntegrationOutcome } from "./factoryTypes.ts"
import { runGates } from "./gates.ts"
import { revParse } from "./gitRepository.ts"
import { integrationChecks } from "./planChecks.ts"
import { formatDuration } from "./progress.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"

/**
 * Judge the plan tier once on the combined plan tree: the repo-wide gates run
 * on the plan checkout, and any failure fails the plan closed. Every task was
 * already accepted against its own gates when it landed on the plan branch.
 * @returns The plan-branch head that completion records and landing use.
 */
async function runFinalGates(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<IntegrationOutcome> {
  await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)
  const gates = integrationChecks(deps.plan, deps.config)
  const started = Date.now()
  reportTaskStage(deps, INTEGRATION_CARD, "gates")
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Final plan gates: running ${gates.length} approved gates on the combined plan tree before landing.`,
    { stage: "gate" },
  )
  await publishProgress(deps, {
    stage: "gates",
    label: "final plan gates",
    completed: 0,
    total: gates.length,
    startedAt: started,
  })
  const results = await runGates(gates, integrationWorktree, deps.log, {
    signal: deps.signal,
    onProgress: integrationGateReporter(deps, started),
    rejectCheckoutChanges: true,
  })
  const failure = results.findIndex((result) => !result.passed)
  if (failure !== -1) {
    const name = gates[failure]?.name ?? "unknown gate"
    return { ok: false, detail: `final plan gate ${name} failed` }
  }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Final plan gates passed: ${gates.length}/${gates.length} in ${formatDuration(Date.now() - started)}; landing the plan.`,
    { stage: "gate", passed: true },
  )
  const head = await revParse(integrationWorktree, "HEAD")
  deps.log(`final plan gates passed (${gates.length}/${gates.length}); landing the plan.`)
  return { ok: true, plan: deps.plan, head }
}

export { runFinalGates }
