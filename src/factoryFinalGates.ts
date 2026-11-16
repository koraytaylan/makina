import {
  type CheckoutState,
  checkoutState,
  restoreCheckout,
  sameCheckout,
} from "./checkoutSnapshot.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import { excerpt } from "./excerpt.ts"
import { publishProgress } from "./factoryActivity.ts"
import { repairFactoryPlanRecord } from "./factoryContext.ts"
import { integrationGateReporter } from "./factoryReporters.ts"
import type { FactoryDeps, IntegrationOutcome } from "./factoryTypes.ts"
import { type AppliedFix, runGatesApplyingFixes } from "./gateFix.ts"
import type { GateResult } from "./gateResult.ts"
import { runGates } from "./gates.ts"
import { revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { protectedPlanRecordsDirty } from "./integrationEdits.ts"
import { finalSweepChecks } from "./planChecks.ts"
import { formatDuration } from "./progress.ts"
import { mapSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"
import type { Gate } from "./types.ts"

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
 * Judge the plan tier once on the combined plan tree: the repo-wide gates and
 * the plan's own checks run on the plan checkout, and any failure fails the
 * plan closed. No task's own checks run here: every task already passed them
 * in its own sweep before it landed on the plan branch. The sweep keeps going
 * past a failed gate, so one failure names every failing gate for the repair
 * that follows. A failed gate's approved fix is applied and committed by the
 * host, and the whole sweep then judges the fixed tree from its first gate.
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
  const started = Date.now()
  reportTaskStage(deps, INTEGRATION_CARD, "gates")
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Final plan gates: running ${gates.length} approved gates${repeatNote(repeats.length)} on the combined plan tree before landing.`,
    { stage: "gate" },
  )
  await publishProgress(deps, {
    stage: "gates",
    label: "final plan gates",
    completed: 0,
    total: gates.length,
    startedAt: started,
  })
  let pass: CheckoutState | undefined
  const sweep = await runGatesApplyingFixes(gates, integrationWorktree, deps.log, {
    signal: deps.signal,
    onProgress: integrationGateReporter(deps, started),
    rejectCheckoutChanges: true,
    continueAfterFailure: true,
    beforePass: async () => {
      pass = await checkoutState(integrationWorktree)
    },
    settleFixes: (fixes) => commitGateFixes(deps, integrationWorktree, fixes),
  })
  const { results, unstable } = await confirmFailures(deps, gates, sweep.results, {
    integrationWorktree,
    pass,
  })
  const failures = results.flatMap((result, index) => {
    if (result.passed) {
      return []
    }
    const name = gates[index]?.name ?? "unknown gate"
    return [{ name: `${name}${standsFor(name, repeats)}`, output: result.output }]
  })
  if (failures.length > 0) {
    await discardFixLeftovers(deps, integrationWorktree, pass)
    return finalGateFailure(failures, results.length, gates.length)
  }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Final plan gates passed: ${gates.length}/${gates.length} in ${formatDuration(Date.now() - started)}; landing the plan.${unstableNote(unstable)}`,
    { stage: "gate", passed: true },
  )
  const head = await revParse(integrationWorktree, "HEAD")
  deps.log(`final plan gates passed (${gates.length}/${gates.length}); landing the plan.`)
  return { ok: true, plan: deps.plan, head }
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
 * Run every gate whose own command failed once more on the unchanged tree. A
 * failure that repeats stands; a gate that passes the second time proved the
 * tree can pass, so it counts as passed and is named as unstable, never
 * silently. Nothing is confirmed on a tree that is no longer the one the pass
 * judged (a host-detected violation, or a refused fix's leftovers), and a
 * timeout or a failed setup is never run again.
 */
async function confirmFailures(
  deps: FactoryDeps,
  gates: readonly Gate[],
  results: GateResult[],
  checkout: { integrationWorktree: string; pass: CheckoutState | undefined },
): Promise<{ results: GateResult[]; unstable: string[] }> {
  const { integrationWorktree, pass } = checkout
  const unstable: string[] = []
  const judged = pass !== undefined && sameCheckout(pass, await checkoutState(integrationWorktree))
  if (!judged || results.some((result) => result.violation)) {
    return { results, unstable }
  }
  const confirmed = await mapSequentially(results, async (result, index) => {
    const gate = gates[index]
    if (gate === undefined || result.passed || result.preparation || result.timedOut) {
      return result
    }
    deps.log(`gate '${gate.name}': failed; running it once more to confirm the failure`)
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Final plan gates: '${gate.name}' failed; running it once more to confirm.`,
      { stage: "gate" },
    )
    const [again] = await runGates([gate], integrationWorktree, deps.log, {
      signal: deps.signal,
      rejectCheckoutChanges: true,
    })
    if (!again?.passed) {
      return {
        ...result,
        output: `${result.output}\nThe host ran this gate a second time on the same tree and it failed again.`,
      }
    }
    deps.log(
      `gate '${gate.name}': passed when run again on the same tree; its proof is not deterministic`,
    )
    unstable.push(gate.name)
    return {
      ...again,
      output: `${again.output}\nThis gate failed once and passed when the host ran it again on the same tree.`,
    }
  })
  return { results: confirmed, unstable }
}

/**
 * Return the plan checkout to the commit the failed pass was judging when a
 * refused fix left edits behind. A checkout that was already dirty when the
 * pass began holds work this never discards.
 */
async function discardFixLeftovers(
  deps: FactoryDeps,
  integrationWorktree: string,
  pass: CheckoutState | undefined,
): Promise<void> {
  if (!pass?.clean || sameCheckout(pass, await checkoutState(integrationWorktree))) {
    return
  }
  if (!(await restoreCheckout(integrationWorktree, pass, { allowDetached: false }))) {
    deps.log(
      "final plan gates: the plan checkout could not be returned to the commit the sweep judged; the changes a refused fix left stay there as unaccepted edits",
    )
  }
}

/**
 * Commit the fixes one pass applied, exactly as they left the plan checkout, so
 * the next pass judges a tree the plan branch holds. A fix that touched the
 * protected plan records is refused uncommitted.
 * @returns The refusal, or undefined once the fixes are committed or changed nothing.
 */
async function commitGateFixes(
  deps: FactoryDeps,
  integrationWorktree: string,
  fixes: readonly AppliedFix[],
): Promise<string | undefined> {
  const names = fixes.map((fix) => `'${fix.gate}'`).join(", ")
  if (await protectedPlanRecordsDirty(integrationWorktree)) {
    return `The approved fix of gate ${names} changed protected plan records; a fix may only rewrite project files.`
  }
  if (await statusClean(integrationWorktree)) {
    return undefined
  }
  // Hook-free, so the committed tree is exactly the tree the fix left for the next pass.
  await commitAll(integrationWorktree, `chore: apply the approved fix of gate ${names}`, {
    withoutHooks: true,
  })
  deps.log(`final plan gates: committed the approved fix of gate ${names} on the plan branch`)
  return undefined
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
