/** The final plan gates: the plan tier judged on the completed plan tree before the plan lands. */

import type { Checkpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import { refusalOf } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { repairFactoryPlanRecord } from "./factoryContext.ts"
import { gateMilestones } from "./factoryReporters.ts"
import type { FactoryDeps, IntegrationOutcome } from "./factoryTypes.ts"
import { combinedBlockerFingerprint } from "./gateFingerprint.ts"
import { shortOid } from "./git.ts"
import { branchHead, revParse } from "./gitRepository.ts"
import {
  hostConfigurationRule,
  hostConfigurationSince,
  MAX_NAMED_PATHS,
  singleMergeBase,
} from "./hostConfigurationChanges.ts"
import { HostConfigurationRefusedError } from "./hostConfigurationRefusedError.ts"
import { finalSweepChecks } from "./planChecks.ts"
import {
  type FailedSweep,
  FINAL_SWEEP,
  MAX_GATE_EVIDENCE_CHARACTERS,
  runPlanTier,
  type SweepOccasion,
} from "./planTierSweep.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { unattendedGateIssue } from "./verificationScope.ts"

/** The final sweep as a run names it: before landing, or before delivery as a request. */
function finalSweepOccasion(deps: FactoryDeps): SweepOccasion {
  if (deps.config.delivery === undefined) {
    return FINAL_SWEEP
  }
  return { ...FINAL_SWEEP, when: " before delivery", next: nextStep(deps) }
}

/** What the run does once the final plan gates passed. */
function nextStep(deps: FactoryDeps): string {
  if (deps.config.delivery === undefined) {
    return FINAL_SWEEP.next
  }
  return "delivering the plan as a request"
}

/** Announce, then settle, the plan record against the integration checkout before the final gates. */
async function checkFinalPlanRecord(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<void> {
  await using notices = gateMilestones(deps.api, deps.invokingSessionID, deps.signal)
  notices.post(
    `Final plan gates: checking the plan record of ${deps.plan.slug} against the integration checkout.`,
    { stage: "gates" },
  )
  await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)
}

/**
 * Refuse a plan branch that brings a change of host configuration, before any gate runs on it or it is
 * landed, delivered or pushed: whatever a role committed there never reached a person's judgement.
 * @throws {HostConfigurationRefusedError} The refusal naming the plan branch, the paths and how a person
 * takes them out; the run settles it as a stop.
 */
async function refuseHostConfiguration(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<void> {
  const base = await branchHead(deps.root, deps.config.baseBranch)
  const paths = await hostConfigurationSince(integrationWorktree, base, "HEAD")
  if (paths.length === 0) {
    return
  }
  const mergeBase = shortOid(await singleMergeBase(integrationWorktree, base, "HEAD"))
  let listing = ""
  if (paths.length > MAX_NAMED_PATHS) {
    listing = `; more paths are involved than are named, so list every path the plan branch changed with git diff --no-renames --name-only ${mergeBase} HEAD in the same checkout and take out each host configuration one among them`
  }
  const rule = hostConfigurationRule(paths)
  throw new HostConfigurationRefusedError(
    refusalOf(
      `plan branch ${checkpoint.planBranch} changes ${rule}; no gate was run and nothing was landed or delivered, and the plan branch is preserved. To go on, take the change out of the plan branch (in ${integrationWorktree}: for each path, git checkout ${mergeBase} -- <path> when the base has it, git rm -- <path> when it does not; then git commit${listing}), make the change yourself on ${deps.config.baseBranch} if you want it, and run the plan again`,
    ),
    { rule, planBranch: checkpoint.planBranch },
  )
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
  await refuseHostConfiguration(deps, checkpoint, integrationWorktree)
  const { gates, repeats } = finalSweepChecks(deps.plan, deps.config)
  const issue = unattendedGateIssue(deps)
  if (issue !== undefined) {
    return { ok: false, detail: issue, evidence: issue }
  }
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
    occasion: finalSweepOccasion(deps),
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
    { id: deps.invokingSessionID, signal: deps.signal },
    `Final plan gates: the plan declares no repo-wide gate; every task passed its own gates, so ${nextStep(deps)}.`,
    { stage: "gate", passed: true },
  )
  deps.log(`final plan gates: no plan-tier gate is declared; ${nextStep(deps)}.`)
  return { ok: true, plan: deps.plan, gates: [], head: await revParse(integrationWorktree, "HEAD") }
}

/** Failing final gates whose output a failure report quotes; later ones are named only. */
const MAX_QUOTED_GATE_FAILURES = 3

/**
 * The failed sweep's outcome: every failing gate named in `detail`, and the bounded
 * output of the first few in `evidence`, so a repair starts from the gates' own
 * diagnostics instead of rerunning them. A sweep a violation ended says how far it got, and a
 * sweep whose in-run correction was discarded says why. Only the failed gates identify
 * the blocker, so the correction's wording cannot buy more attempts.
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
  const finalGateFingerprint = combinedBlockerFingerprint([
    { output: detail },
    ...failures.map(({ result }) => result),
  ])
  return { ok: false, detail, evidence: quoted.join("\n\n"), finalGateFingerprint }
}

export { runFinalGates }
