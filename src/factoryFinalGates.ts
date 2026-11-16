/** The final plan gates: the plan tier judged on the completed plan tree before the plan lands. */
import type { Checkpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import { excerpt } from "./excerpt.ts"
import { repairFactoryPlanRecord } from "./factoryContext.ts"
import type { FactoryDeps, IntegrationOutcome } from "./factoryTypes.ts"
import { revParse } from "./gitRepository.ts"
import { finalSweepChecks } from "./planChecks.ts"
import {
  type FailedSweep,
  FINAL_SWEEP,
  MAX_GATE_EVIDENCE_CHARACTERS,
  runPlanTier,
} from "./planTierSweep.ts"
import { roleMilestone } from "./sessionActivity.ts"

/** Announce, then settle, the plan record against the integration checkout before the final gates. */
async function checkFinalPlanRecord(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<void> {
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Final plan gates: checking the plan record of ${deps.plan.slug} against the integration checkout.`,
    { stage: "gates" },
  )
  await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)
}

/**
 * Judge the plan tier on the completed plan tree: the repo-wide gates and the plan's own checks
 * run on the plan checkout. No task's own checks run here: every task already passed them in its
 * own sweep before it landed on the plan branch. A gate whose own command fails is corrected in
 * the run and the tier judges the corrected tree again; a failure no correction cleared fails
 * the plan closed, naming every failing gate for the repair that follows.
 * @returns The plan-branch head that completion records and landing use.
 */
async function runFinalGates(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<IntegrationOutcome> {
  await checkFinalPlanRecord(deps, checkpoint, integrationWorktree)
  const { gates, repeats } = finalSweepChecks(deps.plan, deps.config)
  if (gates.length === 0) {
    return landWithoutPlanTier(deps, integrationWorktree)
  }
  if (repeats.length > 0) {
    deps.log(
      `final plan gates: ${countOf(repeats.length, "repeated check")} run once, with the first check of the same command: ${repeats.map((repeat) => `${repeat.name} (${repeat.standsIn})`).join(", ")}`,
    )
  }
  const outcome = await runPlanTier(deps, checkpoint, integrationWorktree, {
    gates,
    repeats,
    occasion: FINAL_SWEEP,
  })
  if ("failures" in outcome) {
    return finalGateFailure(outcome, gates.length, outcome.uncorrected)
  }
  return outcome
}

/** Accept a plan that declares no plan-tier gate: every task passed its own gates, so nothing runs. */
async function landWithoutPlanTier(
  deps: FactoryDeps,
  integrationWorktree: string,
): Promise<IntegrationOutcome> {
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    "Final plan gates: the plan declares no repo-wide gate; every task passed its own gates, so landing the plan.",
    { stage: "gate", passed: true },
  )
  deps.log("final plan gates: no plan-tier gate is declared; landing the plan.")
  return { ok: true, plan: deps.plan, head: await revParse(integrationWorktree, "HEAD") }
}

/** Failing final gates whose output a failure report quotes; later ones are named only. */
const MAX_QUOTED_GATE_FAILURES = 3

/**
 * The failed sweep's outcome: every failing gate named in `detail`, and the bounded
 * output of the first few in `evidence`, so a repair starts from the gates' own
 * diagnostics instead of rerunning them. A sweep a violation ended says how far it got, and a
 * sweep whose in-run correction was discarded says why.
 */
function finalGateFailure(
  sweep: FailedSweep,
  total: number,
  uncorrected: string | undefined,
): IntegrationOutcome {
  const { failures, ran } = sweep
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
  const quoted = failures
    .slice(0, MAX_QUOTED_GATE_FAILURES)
    .map((failure) => excerpt(failure.result.output, MAX_GATE_EVIDENCE_CHARACTERS))
  if (uncorrected !== undefined) {
    quoted.push(`The host's in-run correction did not stand: ${uncorrected}`)
  }
  return { ok: false, detail, evidence: quoted.join("\n\n") }
}

export { runFinalGates }
