import type { Checkpoint } from "./checkpointTypes.ts"
import { excerpt } from "./excerpt.ts"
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
 * on the plan checkout, and any failure fails the plan closed. The sweep keeps
 * going past a failed gate, so one failure names every failing gate for the
 * repair that follows. Every task was already accepted against its own gates
 * when it landed on the plan branch.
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
    continueAfterFailure: true,
  })
  const failures = results.flatMap((result, index) => {
    if (result.passed) {
      return []
    }
    return [{ name: gates[index]?.name ?? "unknown gate", output: result.output }]
  })
  if (failures.length > 0) {
    return finalGateFailure(failures, results.length, gates.length)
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

/** Failing final gates whose output a failure report quotes; later ones are named only. */
const MAX_QUOTED_GATE_FAILURES = 3

/** Bound on one quoted failing gate's output, so the report fits a repair request. */
const MAX_GATE_EVIDENCE_CHARACTERS = 3000

/**
 * The failed sweep's outcome: every failing gate named in `detail`, and the bounded
 * output of the first few in `evidence`, so a repair starts from the gates' own
 * diagnostics instead of rerunning them. A sweep a violation ended says how far it got.
 */
function finalGateFailure(
  failures: readonly { name: string; output: string }[],
  ran: number,
  total: number,
): IntegrationOutcome {
  const names = failures.map((failure) => failure.name)
  let detail: string
  if (names.length === 1) {
    detail = `final plan gate ${names[0]} failed`
  } else {
    detail = `${names.length} final plan gates failed: ${names.join(", ")}`
  }
  if (ran < total) {
    detail += ` (the sweep stopped after ${ran}/${total} gates)`
  }
  const quoted = failures.slice(0, MAX_QUOTED_GATE_FAILURES)
  const evidence = quoted
    .map((failure) => excerpt(failure.output, MAX_GATE_EVIDENCE_CHARACTERS))
    .join("\n\n")
  return { ok: false, detail, evidence }
}

export { runFinalGates }
