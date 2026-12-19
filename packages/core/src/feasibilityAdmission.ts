import { join } from "node:path"
import { planRecordsRefusal } from "./baseCheckout.ts"
import { loadCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { BASE_BRANCH_CONFIG_KEY } from "./commandText.ts"
import { refusalOf } from "./errorMessage.ts"
import { executionIssue, planRecordPrefix } from "./executionContract.ts"
import { runExecutionChecks, WITNESS_SCOPE } from "./executionWitness.ts"
import { configuredModelIssue, type ReadinessModelLookup } from "./feasibilityModels.ts"
import { PREFLIGHT_SCOPE, preflightAt } from "./feasibilityPreflight.ts"
import { feasibilityIssue } from "./feasibilitySection.ts"
import { lstatIfPresent } from "./fsPath.ts"
import type { GateRunOptions } from "./gateResult.ts"
import { currentBranch, tryRepositoryRoot } from "./gitRepository.ts"
import { hostRefusal } from "./hostSupport.ts"
import { logCheckoutCleanup } from "./lifecycle.ts"
import { noop } from "./noop.ts"
import { pendingTasks, verificationIssue } from "./planChecks.ts"
import { verifyPlanRecordReadiness } from "./planRecord.ts"
import { hostConfigurationTouchIssues, juniorTaskIssues } from "./planTaskGrain.ts"
import {
  provenReadiness,
  type ReadinessInputs,
  readinessKey,
  recordReadiness,
} from "./readinessProof.ts"
import { verifiedExecutionBaseline } from "./recoverAdmission.ts"
import { inReviewNote } from "./runInReview.ts"
import type { ModelGrammar } from "./sessionShapes.ts"
import { planStatusError } from "./statusDependencies.ts"
import type { FactoryConfig, Plan, Task } from "./types.ts"

/**
 * Tagged admission outcome; thrown errors remain proof or record failures. A
 * ready outcome carries the host evidence blocks its preflight and execution
 * witnesses returned, so callers never reconstruct evidence from log text. A
 * refusal is `repairable` when it names a defect of the plan itself, which the
 * repair workflow may correct, rather than of the repository, its other plans
 * or the user's settings.
 */
type AdmissionOutcome =
  | { kind: "ready"; evidence: string[] }
  | { kind: "nothing"; reason: string }
  | { kind: "refused"; reason: string; repairable: boolean }

/** Options shared by both admission entry points. */
interface AdmissionOptions {
  log: (message: string) => void
  /**
   * Receives every failed proof checkout cleanup message, named by scope;
   * defaults to `log`. Preflight gate output is never logged, but its leaked
   * checkouts always reach this sink.
   */
  cleanupLog?: (message: string) => void
  /** Told each readiness gate as it starts, so the run view names the proof under way. */
  onProgress?: GateRunOptions["onProgress"]
  signal?: AbortSignal
  modelExists?: ReadinessModelLookup
  /** The host grammar that words a configured model the host does not offer. */
  modelGrammar: ModelGrammar
  /**
   * Enforce {@link feasibilityIssue} for a plan with an unlanded saved run.
   * Plans without a checkpoint stay exempt so older contracts remain loadable and
   * repairable; a saved run must not resume on a contract without witnesses.
   */
  requireFeasibilityForSavedRun?: boolean
}

/**
 * Outcome of the cheap structural admission checks: a refusal, "nothing to
 * run", or the saved checkpoint (if any) the witness proof continues from.
 */
type AdmissionPrecheck =
  Exclude<AdmissionOutcome, { kind: "ready" }> | { kind: "proceed"; saved: Checkpoint | undefined }

/**
 * The repository checks every run needs before anything else, a feedback round's included: a system
 * makina runs on, with the repository off any Windows drive (hostSupport.ts), a Git repository on
 * the configured base branch with a clean tree, and the plan's dependencies complete.
 * @returns The refusal, or undefined when every check holds.
 */
async function repositoryRefusal(
  root: string,
  plan: Plan,
  config: FactoryConfig,
): Promise<string | undefined> {
  const host = await hostRefusal(root)
  if (host !== undefined) {
    return host
  }
  if ((await tryRepositoryRoot(root)) === undefined) {
    return `refused: ${root} is not a git repository — the makina factory works inside git repositories only (it creates per-task worktrees, branches, and landings)`
  }
  const branch = await currentBranch(root)
  if (branch !== config.baseBranch) {
    return `refused: the repository is on '${branch}' but ${BASE_BRANCH_CONFIG_KEY} is '${config.baseBranch}' — check out the base branch first`
  }
  const records = await planRecordsRefusal(root)
  if (records !== undefined) {
    return refusalOf(records)
  }
  return await planStatusError(root, plan.slug, plan.dependsOn)
}

/**
 * Cheap read-only admission checks that need no model and no checkout: the
 * {@link repositoryRefusal} checks and at least one runnable task. Callers order these before
 * model resolution and the multi-minute witness proof, which
 * {@link implementationAdmission} always reruns from here.
 */
async function implementationPrecheck(
  root: string,
  plan: Plan,
  config: FactoryConfig,
): Promise<AdmissionPrecheck> {
  const repository = await repositoryRefusal(root, plan, config)
  if (repository) {
    return { kind: "refused", reason: repository, repairable: false }
  }
  const bounds = await juniorBoundIssues(root, pendingTasks(plan))
  if (bounds.length > 0) {
    return {
      kind: "refused",
      reason: `refused: pending tasks exceed the junior-task bounds: ${bounds.join("; ")}; re-plan them as smaller tasks with exact file touches`,
      repairable: true,
    }
  }
  const configured = hostConfigurationTouchIssues(pendingTasks(plan))
  if (configured.length > 0) {
    return {
      kind: "refused",
      reason: `refused: pending tasks touch host configuration: ${configured.join("; ")}; take those paths out of the tasks, since a person makes those changes`,
      repairable: true,
    }
  }
  const saved = await loadCheckpoint(root, plan.slug)
  // A run in review runs only as a feedback round, admitted by its own rules; it has no task to run.
  if (saved?.phase === "review") {
    return {
      kind: "nothing",
      reason: `nothing to run: plan ${plan.slug} is ${inReviewNote(saved)}`,
    }
  }
  if ((!saved || saved.phase === "landed") && pendingTasks(plan).length === 0) {
    return {
      kind: "nothing",
      reason: `nothing to run: every task of ${plan.slug} is already done or gated`,
    }
  }
  return { kind: "proceed", saved }
}

/**
 * Junior-task bound violations among tasks about to run: the authored bounds, plus
 * any touch that names an existing directory rather than one file.
 */
async function juniorBoundIssues(root: string, tasks: readonly Task[]): Promise<string[]> {
  const directories = await Promise.all(
    tasks.flatMap((task) => task.touches.map((touch) => existingDirectoryIssue(root, task, touch))),
  )
  return [...juniorTaskIssues(tasks), ...directories.filter((issue) => issue !== undefined)]
}

/** A touch that names an existing directory rather than one file, if it does. */
async function existingDirectoryIssue(
  root: string,
  task: Task,
  touch: string,
): Promise<string | undefined> {
  const stat = await lstatIfPresent(join(root, touch))
  if (stat?.isDirectory()) {
    return `task '${task.id}' touch '${touch}' is an existing directory; name its files`
  }
  return undefined
}

/**
 * Shared read-only implementation admission proof; repair must not maintain a
 * weaker copy. Cheap structural checks run first, then the configured role
 * models, then the plan records, saved baseline and execution witnesses.
 */
async function implementationAdmission(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  options: AdmissionOptions,
): Promise<AdmissionOutcome> {
  const precheck = await implementationPrecheck(root, plan, config)
  if (precheck.kind !== "proceed") {
    return precheck
  }
  const modelIssue = await configuredModelIssue(root, config, {
    grammar: options.modelGrammar,
    modelExists: options.modelExists,
    signal: options.signal,
  })
  if (modelIssue) {
    return { kind: "refused", reason: modelIssue, repairable: false }
  }
  return await witnessAdmission(root, plan, config, { ...options, saved: precheck.saved })
}

/** Logs each proof block in order; a helper so the caller stays within the function-length bound. */
function logBlocks(log: (message: string) => void, blocks: readonly string[]): void {
  for (const block of blocks) {
    log(block)
  }
}

/**
 * Plan-record, saved-baseline, contract and witness proof after the cheap checks
 * passed. The fresh-checkout proofs are skipped only when the plan's latest
 * passed proof ran on identical inputs; every cheap check and the
 * baseline-unchanged check still run.
 */
async function witnessAdmission(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  options: AdmissionOptions & { saved: Checkpoint | undefined },
): Promise<AdmissionOutcome> {
  const refused = (reason: string): AdmissionOutcome => ({
    kind: "refused",
    reason,
    repairable: true,
  })
  const { saved, cleanupLog = options.log } = options
  await verifyPlanRecordReadiness(root, plan)
  const baseline = await verifiedExecutionBaseline(root, plan, config, cleanupLog)
  if (options.requireFeasibilityForSavedRun && saved && saved.phase !== "landed") {
    const feasibilityError = feasibilityIssue(baseline.plan)
    if (feasibilityError) {
      return refused(`refused: ${feasibilityError}`)
    }
  }
  const issue = verificationIssue(baseline.plan, config)
  if (issue) {
    return refused(`refused: ${issue}`)
  }
  const executionError = executionIssue(baseline.plan, await planRecordPrefix(root, baseline.plan))
  if (executionError) {
    return refused(`refused: ${executionError}`)
  }
  const inputs: ReadinessInputs = {
    root,
    plan: baseline.plan,
    config,
    ref: baseline.ref,
    approvalRef: baseline.approvalRef,
  }
  const key = await readinessKey(inputs)
  const proven = provenReadiness(key)
  const evidence = proven ?? (await readinessEvidence(inputs, options, cleanupLog))
  await baseline.unchanged()
  const current = await readinessKey(inputs)
  options.signal?.throwIfAborted()
  if (current.digest !== key.digest) {
    return {
      kind: "refused",
      reason: refusalOf(
        `the environment changed while checking readiness for ${plan.slug}. Run the plan again.`,
      ),
      repairable: false,
    }
  }
  if (proven === undefined) {
    recordReadiness(key, evidence)
  } else {
    options.log(
      `Readiness proof reused for ${plan.slug}: the plan, the settings, the environment and both baseline commits are the ones it last passed on`,
    )
  }
  return { kind: "ready", evidence }
}

async function readinessEvidence(
  { root, plan, approvalRef, ref }: ReadinessInputs,
  options: AdmissionOptions,
  cleanupLog: (message: string) => void,
): Promise<string[]> {
  const preflight = await preflightAt({
    plan,
    directory: root,
    ref: approvalRef,
    clean: "planRecord",
    log: noop,
    signal: options.signal,
    onProgress: options.onProgress,
    onCleanupFailure: logCheckoutCleanup(PREFLIGHT_SCOPE, cleanupLog),
  })
  logBlocks(options.log, preflight)
  const execution = await runExecutionChecks(root, plan, options.log, {
    signal: options.signal,
    baselineRef: ref,
    integrationBaselineRef: approvalRef,
    onProgress: options.onProgress,
    onCleanupFailure: logCheckoutCleanup(WITNESS_SCOPE, cleanupLog),
  })
  return [...preflight, ...execution]
}

export type { AdmissionOptions, AdmissionOutcome, AdmissionPrecheck }
export { implementationAdmission, implementationPrecheck, repositoryRefusal }
