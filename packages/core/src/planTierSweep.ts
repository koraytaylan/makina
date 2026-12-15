/**
 * The plan tier on the plan checkout: one sweep of the repo-wide gates and the plan's own checks,
 * the host's approved fixes, the in-run correction of a gate whose own command failed, and the
 * sweep again on the corrected tree. The final plan gates run it before the plan lands, and the
 * run runs it after landings while a whole sweep stays short, so the plan tree is corrected when
 * a landing breaks it rather than when the last task has landed.
 */

import { type CardGateRows, cardGateRows } from "./cardGateAgents.ts"
import {
  type CheckoutState,
  checkoutState,
  restoreCheckout,
  sameCheckout,
} from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { excerpt } from "./excerpt.ts"
import { publishProgress } from "./factoryActivity.ts"
import { confirmFailures } from "./factoryGateConfirm.ts"
import { integrationGateReporter } from "./factoryReporters.ts"
import type { FactoryDeps, IntegrationOutcome } from "./factoryTypes.ts"
import { type AppliedFix, type FixedSweep, runGatesApplyingFixes } from "./gateFix.ts"
import type { GateResult } from "./gateResult.ts"
import { revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { hostConfigurationRule, hostConfigurationUncommitted } from "./hostConfigurationChanges.ts"
import { protectedPlanRecordsDirty } from "./integrationEdits.ts"
import {
  clearReturnedCorrection,
  GATE_FIX_SUBJECT_LEAD,
  recordPlanCorrection,
} from "./planCorrectionRecord.ts"
import { correctPlanGates } from "./planGateCorrection.ts"
import { formatDuration } from "./progress.ts"
import type { CorrectionOutcome } from "./reviewedCorrection.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage, runCardAgentSink } from "./taskStages.ts"
import type { Gate } from "./types.ts"

/** The gates one sweep runs and the checks each stands for. */
interface PlanTier {
  gates: Gate[]
  repeats: { name: string; standsIn: string }[]
}

/** How a sweep names itself and what follows its pass. */
interface SweepOccasion {
  /** The sweep's name at the start of its notices, such as "Final plan gates". */
  title: string
  /** The sweep's name inside a sentence and in the progress label. */
  label: string
  /** When the sweep runs, as the end of its opening notice; empty when the title says it. */
  when: string
  /** What the host does once the sweep passed. */
  next: string
}

/** The sweep that judges the completed plan before it lands. */
const FINAL_SWEEP: SweepOccasion = {
  title: "Final plan gates",
  label: "final plan gates",
  when: " before landing",
  next: "landing the plan",
}

/** The sweep that judges the plan tree after a task landed, while other tasks still run. */
const LANDING_SWEEP: SweepOccasion = {
  title: "Plan gates after a landing",
  label: "plan gates after a landing",
  when: "",
  next: "the run continues",
}

/** A failed sweep: every failing gate with its result, and how many gates ran. */
interface FailedSweep {
  failures: { name: string; gate: Gate; result: GateResult }[]
  ran: number
}

/** Bound on one failing gate's output in a report or a correction packet. */
const MAX_GATE_EVIDENCE_CHARACTERS = 3000

/**
 * Judge the plan tier on the plan checkout until it passes or a failure stands. A gate whose own
 * command failed is corrected in the run and the whole tier judges the corrected tree from its
 * first gate; a correction the next sweep proves is not charged to the run's budget. The duration
 * of the first sweep is kept on the checkpoint, which decides whether later landings are swept.
 * @returns The accepted plan head, or the failed sweep with why no correction stood.
 */
function runPlanTier(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
  tier: PlanTier & { occasion: SweepOccasion },
): Promise<IntegrationOutcome | (FailedSweep & { uncorrected?: string })> {
  let corrected = false
  return repeatSequentially(async (attempt) => {
    const sweep = await sweepPlanTier(deps, checkpoint, integrationWorktree, tier)
    if (attempt === 0) {
      checkpoint.planTierMs = sweep.cleanPassMs
      await saveCheckpoint(deps.root, checkpoint)
    }
    if (!("failures" in sweep)) {
      if (corrected) {
        // The correction is judged now: the tier passes on the tree it left.
        checkpoint.planGateCorrections = Math.max(0, (checkpoint.planGateCorrections ?? 0) - 1)
        await saveCheckpoint(deps.root, checkpoint)
      }
      return sweep
    }
    const correction = await correctFailedGates(deps, checkpoint, integrationWorktree, {
      sweep,
      title: tier.occasion.title,
    })
    if (correction?.corrected) {
      corrected = true
      return REPEAT
    }
    return { ...sweep, uncorrected: correction?.reason }
  })
}

/**
 * Hand the gates whose own command failed to an in-run correction. A timeout, a failed setup, a
 * refused fix and a host-detected violation are not a defect of the tree, so they are never
 * corrected. A violation invalidates the checkout for the whole pass, including earlier failures.
 */
function correctFailedGates(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
  failed: { sweep: FailedSweep; title: string },
): Promise<CorrectionOutcome | undefined> {
  if (failed.sweep.failures.some(({ result }) => result.violation)) {
    return Promise.resolve(undefined)
  }
  const own = failed.sweep.failures.filter(
    ({ result }) =>
      !(result.violation || result.timedOut || result.preparation || result.fixRefused),
  )
  if (own.length === 0) {
    return Promise.resolve(undefined)
  }
  return correctPlanGates(deps, checkpoint, {
    integrationWorktree,
    title: failed.title,
    failures: own.map(({ name, gate, result }) => ({
      name,
      command: gate.command,
      output: excerpt(result.output, MAX_GATE_EVIDENCE_CHARACTERS),
    })),
  })
}

/**
 * One sweep of the plan tier on the plan checkout. The sweep keeps going past a failed gate, so
 * one failure names every failing gate. A failed gate's approved fix is applied and committed by
 * the host, and the whole sweep then judges the fixed tree from its first gate. The commit a pass
 * judges is saved on the checkpoint before its fixes run and cleared once they are committed or the
 * checkout is proven back at what the pass judged; fixes that end any other way leave the record for
 * the next run.
 * @returns The accepted outcome when every gate passed, otherwise the failed sweep.
 */
async function sweepPlanTier(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
  tier: PlanTier & { occasion: SweepOccasion },
): Promise<(IntegrationOutcome | FailedSweep) & { cleanPassMs: number }> {
  const { gates, repeats, occasion } = tier
  const started = Date.now()
  reportTaskStage(deps, INTEGRATION_CARD, "gates")
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `${occasion.title}: running ${gates.length} approved gates${repeatNote(repeats.length)} on the combined plan tree${occasion.when}.`,
    { stage: "gate" },
  )
  await publishProgress(deps, {
    stage: "gates",
    label: occasion.label,
    completed: 0,
    total: gates.length,
    startedAt: started,
  })
  const rows = cardGateRows(runCardAgentSink(deps, INTEGRATION_CARD))
  const inputDigests = new Map<number, string>()
  const { sweep, pass, cleanPassMs } = await runTierGates(deps, checkpoint, integrationWorktree, {
    gates,
    started,
    rows,
    inputDigests,
  })
  const { results, unstable } = await confirmFailures(deps, gates, sweep.results, {
    integrationWorktree,
    pass,
    inputDigests,
  })
  // A gate the second run changed the verdict of shows as that run left it.
  results.forEach((result, index) => {
    const gate = gates[index]
    if (gate !== undefined && result.passed !== sweep.results[index]?.passed) {
      rows?.result(gate, result)
    }
  })
  const failures = results.flatMap((result, index) => {
    const gate = gates[index]
    if (result.passed || gate === undefined) {
      return []
    }
    return [{ name: `${gate.name}${standsFor(gate.name, repeats)}`, gate, result }]
  })
  // Fixes that were not committed end here, whether or not the pass failed.
  if (failures.length > 0 || checkpoint.planCorrection !== undefined) {
    await discardFixLeftovers(deps, checkpoint, integrationWorktree, pass)
  }
  if (failures.length > 0) {
    return { failures, ran: results.length, cleanPassMs }
  }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `${occasion.title} passed: ${gates.length}/${gates.length} in ${formatDuration(Date.now() - started)}; ${occasion.next}.${unstableNote(unstable)}`,
    { stage: "gate", passed: true },
  )
  const head = await revParse(integrationWorktree, "HEAD")
  deps.log(`${occasion.label} passed (${gates.length}/${gates.length}); ${occasion.next}.`)
  return { ok: true, plan: deps.plan, head, cleanPassMs }
}

/**
 * One sweep's gates on the plan checkout, with the approved fixes the host applies and commits
 * between passes. Each gate shows as an agent row of the integration card, ended as the sweep ends.
 * @returns The sweep, and the checkout state its last pass judged.
 */
async function runTierGates(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
  sweeping: {
    gates: Gate[]
    started: number
    rows: CardGateRows | undefined
    inputDigests: Map<number, string>
  },
): Promise<{ sweep: FixedSweep; pass: CheckoutState | undefined; cleanPassMs: number }> {
  const { gates, started, rows } = sweeping
  const report = integrationGateReporter(deps, started)
  let pass: CheckoutState | undefined
  let passStarted = started
  try {
    const sweep = await runGatesApplyingFixes(gates, integrationWorktree, deps.log, {
      signal: deps.signal,
      onProgress: (progress) => {
        rows?.progress(progress)
        return report(progress)
      },
      inputDigests: sweeping.inputDigests,
      onResult: rows?.result,
      onRunning: rows?.running,
      rejectCheckoutChanges: true,
      continueAfterFailure: true,
      beforePass: async () => {
        passStarted = Date.now()
        pass = await checkoutState(integrationWorktree, deps.signal)
        return pass.snapshot
      },
      beforeFixes: async () => {
        if (pass?.clean) {
          await recordPlanCorrection(deps.root, checkpoint, { kept: pass.head, fix: true })
        }
      },
      settleFixes: (fixes) => commitGateFixes(deps, checkpoint, integrationWorktree, fixes),
    })
    return { sweep, pass, cleanPassMs: Date.now() - passStarted }
  } finally {
    rows?.settle(deps.signal)
  }
}

/**
 * The checks a failed gate also stood for: each declares the same command, so the failure is
 * theirs too and a repair must know every task whose proof it is.
 */
function standsFor(name: string, repeats: readonly { name: string; standsIn: string }[]): string {
  const others = repeats.filter((repeat) => repeat.standsIn === name).map((repeat) => repeat.name)
  if (others.length === 0) {
    return ""
  }
  return ` (also the check ${others.join(", ")})`
}

/** What the sweep's announcement says about checks that run with another check; empty when none do. */
function repeatNote(repeats: number): string {
  if (repeats === 0) {
    return ""
  }
  return ` (${repeats} more repeat one of their commands)`
}

/** What a passing sweep says about gates that only passed when run again; empty when none did. */
function unstableNote(unstable: readonly string[]): string {
  if (unstable.length === 0) {
    return ""
  }
  return ` Not deterministic (failed once, passed when run again on the same tree): ${unstable.join(", ")}.`
}

/**
 * Return the plan checkout to the commit the pass was judging when a refused
 * fix left edits behind, and clear the record that fixes were under way once
 * the checkout is proven as the pass found it. A checkout that was already
 * dirty when the pass began holds work this never discards. Edits that cannot
 * be removed stay recorded on the checkpoint, so no run commits them.
 */
async function discardFixLeftovers(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
  pass: CheckoutState | undefined,
): Promise<void> {
  if (pass === undefined) {
    return
  }
  const left = pass.clean && !sameCheckout(pass, await checkoutState(integrationWorktree))
  if (left && !(await restoreCheckout(integrationWorktree, pass, { allowDetached: false }))) {
    deps.log(
      "plan gates: the plan checkout could not be returned to the commit the sweep judged; the changes a refused fix left stay there, nothing more is committed in it, and the next run returns it before it does anything else there",
    )
  }
  await clearReturnedCorrection(deps.root, checkpoint, pass)
}

/**
 * Commit the fixes one pass applied, exactly as they left the plan checkout, so
 * the next pass judges a tree the plan branch holds, and clear the record that
 * fixes were under way. A fix that touched the protected plan records is
 * refused uncommitted.
 * @returns The refusal, or undefined once the fixes are committed or changed nothing.
 */
async function commitGateFixes(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
  fixes: readonly AppliedFix[],
): Promise<string | undefined> {
  const names = fixes.map((fix) => `'${fix.gate}'`).join(", ")
  if (await protectedPlanRecordsDirty(integrationWorktree)) {
    return `The approved fix of gate ${names} changed protected plan records; a fix may only rewrite project files.`
  }
  const configuration = await hostConfigurationUncommitted(integrationWorktree)
  if (configuration.length > 0) {
    return `The approved fix of gate ${names} changed ${hostConfigurationRule(configuration)}; a fix may only rewrite project files.`
  }
  if (!(await statusClean(integrationWorktree))) {
    // Hook-free, so the committed tree is exactly the tree the fix left for the next pass.
    await commitAll(integrationWorktree, `${GATE_FIX_SUBJECT_LEAD}${names}`)
    deps.log(`plan gates: committed the approved fix of gate ${names} on the plan branch`)
  }
  if (checkpoint.planCorrection !== undefined) {
    checkpoint.planCorrection = undefined
    await saveCheckpoint(deps.root, checkpoint)
  }
  return undefined
}

export type { FailedSweep, PlanTier, SweepOccasion }
export { FINAL_SWEEP, LANDING_SWEEP, MAX_GATE_EVIDENCE_CHARACTERS, runPlanTier }
