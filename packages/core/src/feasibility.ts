import { loadFactoryConfig } from "./config.ts"
import { errorMessage } from "./errorMessage.ts"
import { runExecutionChecks, WITNESS_SCOPE } from "./executionWitness.ts"
import { implementationAdmission } from "./feasibilityAdmission.ts"
import type { ReadinessModelLookup } from "./feasibilityModels.ts"
import { PREFLIGHT_SCOPE, preflightAt } from "./feasibilityPreflight.ts"
import { feasibilityIssue } from "./feasibilitySection.ts"
import type { GateRunOptions } from "./gateResult.ts"
import { holdGateSlotLimit } from "./gateSlots.ts"
import { revParse } from "./gitRepository.ts"
import { logCheckoutCleanup } from "./lifecycle.ts"
import { noop } from "./noop.ts"
import { loadPlan } from "./plan.ts"
import { replayPlanBlockers } from "./planBlockerReplay.ts"
import { planDirPath } from "./planPaths.ts"
import type { ModelGrammar } from "./sessionShapes.ts"
import { unfinishedDependencyEvidence } from "./statusDependencies.ts"
import type { Plan } from "./types.ts"

/** Host inputs of a repair feasibility check: cancellation, the catalog lookup and the grammar. */
interface RepairFeasibilityOptions {
  readonly signal?: AbortSignal
  readonly modelExists?: ReadinessModelLookup
  readonly modelGrammar: ModelGrammar
  /** Told each proof gate as it starts, so the repair's view names the gate under way. */
  readonly onProgress?: GateRunOptions["onProgress"]
}

/**
 * Prove admission even when refusal happened before a checkpoint could be
 * created. Gate output stays quiet, but every failed proof checkout cleanup
 * reaches the returned host evidence or the thrown proof error (see
 * {@link withCleanupEvidence}). A plan waiting only on unfinished dependencies
 * cannot be proved against the baseline yet, so its proof is deferred to its own
 * admission and reported as evidence instead of a failed repair.
 */
async function verifyRepairFeasibility(
  root: string,
  slug: string,
  { signal, modelExists, modelGrammar, onProgress }: RepairFeasibilityOptions,
): Promise<string[]> {
  const plan = await loadPlan(planDirPath(root, slug))
  const waiting = await unfinishedDependencyEvidence(root, plan.slug, plan.dependsOn)
  if (waiting) {
    return [waiting]
  }
  const config = await loadFactoryConfig(root)
  using _proofLimit = holdGateSlotLimit(config.gateSlots)
  return await withCleanupEvidence(async (note) => {
    const outcome = await implementationAdmission(root, plan, config, {
      log: noop,
      cleanupLog: note,
      signal,
      modelExists,
      modelGrammar,
      requireFeasibilityForSavedRun: true,
      onProgress,
    })
    if (outcome.kind === "refused") {
      throw new Error(outcome.reason)
    }
    let evidence: string[]
    if (outcome.kind === "ready") {
      evidence = [...outcome.evidence]
    } else {
      evidence = []
    }
    evidence.push(
      ...(await replayPlanBlockers(root, plan, config, {
        signal,
        onCleanupFailure: logCheckoutCleanup(WITNESS_SCOPE, note),
      })),
    )
    return evidence
  })
}

/**
 * Run a quiet proof whose only cleanup sink is `note`, then name every failed
 * proof checkout cleanup step in one host evidence block: appended to the
 * returned evidence, or to a thrown proof error after its own message. Cleanup
 * failures never change a proof's outcome but must stay visible, and a proof
 * error with no cleanup failure is rethrown unchanged.
 */
async function withCleanupEvidence(
  run: (note: (message: string) => void) => Promise<string[]>,
): Promise<string[]> {
  const cleanup: string[] = []
  const block = () =>
    `Disposable checkout cleanup failed (proof results unchanged):\n${cleanup.join("\n")}`
  let evidence: string[]
  try {
    evidence = await run((message) => cleanup.push(message))
  } catch (error) {
    if (cleanup.length === 0) {
      throw error
    }
    throw new Error(`${errorMessage(error)}\n${block()}`, { cause: error })
  }
  if (cleanup.length === 0) {
    return evidence
  }
  return [...evidence, block()]
}

/**
 * Planning workers may be concurrent; pin the committed plan by OID, run its
 * preflight in a fresh checkout of that commit and its execution witnesses
 * against the same commit, and deliver only host evidence to review. Only this
 * plan's record must be clean and match the pinned commit: sibling plans'
 * uncommitted authoring cannot affect the fresh-checkout proof, and the
 * planning run still requires the whole checkout clean before approval.
 */
async function verifyPlanningExecution(
  root: string,
  plan: Plan,
  signal?: AbortSignal,
  onProgress?: GateRunOptions["onProgress"],
): Promise<string[]> {
  // Without preflight_checks preflightAt would skip the record pin and the
  // witnesses would prove readiness without feasibility evidence.
  const issue = feasibilityIssue(plan)
  if (issue) {
    throw new Error(issue)
  }
  const oid = await revParse(root, "HEAD")
  return await withCleanupEvidence(async (note) => {
    const evidence = await preflightAt({
      plan,
      directory: root,
      ref: oid,
      clean: "planRecord",
      log: noop,
      signal,
      onProgress,
      onCleanupFailure: logCheckoutCleanup(PREFLIGHT_SCOPE, note),
    })
    evidence.push(
      ...(await runExecutionChecks(root, plan, noop, {
        signal,
        baselineRef: oid,
        integrationBaselineRef: oid,
        onProgress,
        onCleanupFailure: logCheckoutCleanup(WITNESS_SCOPE, note),
      })),
    )
    return evidence
  })
}

export type { RepairFeasibilityOptions }
export { verifyPlanningExecution, verifyRepairFeasibility }
