import { loadCheckpoint } from "./checkpoint.ts"
import { MODEL_ROLES, type ModelRole, parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { executionIssue, planRecordPrefix } from "./executionContract.ts"
import { runGates } from "./gates.ts"
import {
  type CleanupFailure,
  currentBranch,
  git,
  gitOk,
  isGitRepo,
  revParse,
  statusClean,
} from "./git.ts"
import {
  guardSharedGitState,
  isolatedCheckout,
  logCheckoutCleanup,
  replayPlanBlockers,
  runExecutionChecks,
  WITNESS_SCOPE,
} from "./lifecycle.ts"
import { ignoreMessage } from "./noop.ts"
import { loadPlan } from "./plan.ts"
import { pendingTasks, verificationIssue } from "./planChecks.ts"
import { planDirPath } from "./planPaths.ts"
import { verifyPlanRecordReadiness } from "./planRecord.ts"
import { verifiedExecutionBaseline } from "./recover.ts"
import { planStatusError } from "./status.ts"
import type { Checkpoint, FactoryConfig, Plan } from "./types.ts"

const FEASIBILITY_SECTION = /^## Feasibility\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/mu
const TABLE_COLUMNS = 4
const TABLE_DELIMITER = /(?<!\\)\|/u
const TABLE_EDGE_PIPES = /^\||(?<!\\)\|$/gu
const TABLE_ESCAPED_PIPE = /\\\|/gu
/** A GFM delimiter row: dash cells, optionally aligned, with optional edge pipes. */
const TABLE_DELIMITER_ROW = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/u
/** Disposable checkout scope of baseline preflight proofs. */
const PREFLIGHT_SCOPE = "preflight"

/**
 * Host catalog lookup for a model reference in `root`; an optional `signal`
 * bounds the request. It never selects a replacement model.
 */
export type ReadinessModelLookup = (
  model: string,
  root: string,
  signal?: AbortSignal,
) => Promise<boolean>

/**
 * Refusal for a factory.toml role model the host catalog lacks; every admission
 * path names the entry with this wording and never substitutes another model.
 */
export function configuredModelRefusal(role: ModelRole, value: string): string {
  return `refused: factory.toml models.${role} = "${value}" is not an available model in this opencode — fix or remove it; the factory never substitutes a model on its own`
}

/**
 * The refusal for the first configured role model, in {@link MODEL_ROLES}
 * order, that the host catalog lacks; unset roles are not looked up and no
 * lookup means no refusal. `signal` reaches every catalog lookup, so a stop
 * cancels in-flight requests and rejects with the abort reason, never a refusal.
 */
export async function configuredModelIssue(
  root: string,
  config: FactoryConfig,
  modelExists?: ReadinessModelLookup,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!modelExists) return undefined
  signal?.throwIfAborted()
  const invalidRole = (
    await Promise.all(
      MODEL_ROLES.map(async (role) => {
        const value = config.models[role]
        if (!value) return
        return (await modelExists(value, root, signal)) ? undefined : { role, value }
      }),
    )
  ).find((result) => result !== undefined)
  signal?.throwIfAborted()
  return invalidRole && configuredModelRefusal(invalidRole.role, invalidRole.value)
}

/** Every runnable packet needs a source-backed compatibility witness, not an escape hatch. */
export function feasibilityIssue(plan: Plan): string | undefined {
  if (!plan.preflightChecks?.length) {
    return `plan ${plan.slug} must declare baseline-only preflight_checks before it can be called implementation-ready`
  }
  const section = FEASIBILITY_SECTION.exec(plan.architecture)?.[1] ?? ""
  const rows = feasibilityRows(section)
  for (const task of pendingTasks(plan)) {
    const matches = rows.filter((candidate) => candidate[0] === task.id)
    const row = matches[0]
    if (matches.length !== 1 || !row || row.length !== TABLE_COLUMNS || row.some((cell) => !cell)) {
      return `ARCHITECTURE.md ## Feasibility must cover task '${task.id}' exactly once: task | constraints and sources | compatibility witness | preflight check`
    }
    if (!plan.preflightChecks.some((check) => check.name === row[3])) {
      return `task '${task.id}' feasibility witness names an unavailable preflight check '${row[3]}'`
    }
  }
  return staleRowIssue(plan, rows)
}

/** Rows for done or gated tasks are legitimate; a row naming no task of the plan is stale. */
function staleRowIssue(plan: Plan, rows: string[][]): string | undefined {
  const known = new Set(plan.tasks.map((task) => task.id))
  const stale = rows.find((row) => !known.has(row[0] ?? ""))
  if (!stale) return undefined
  return `ARCHITECTURE.md ## Feasibility row names unknown task '${stale[0] ?? ""}'; every row must name a task of this plan`
}

/**
 * Data rows of the section's first GFM table: the delimiter row follows a
 * header line, both containing an unescaped pipe, and data rows run until the first blank line or line
 * without an unescaped pipe. Edge pipes are optional, cells split on unescaped
 * pipes, and each cell is unescaped and stripped of code backticks; later
 * tables (such as resource limits) are not feasibility rows.
 */
function feasibilityRows(section: string): string[][] {
  const lines = section.split("\n").map((line) => line.trim())
  // Both rows need a pipe, so a thematic break or setext underline never starts a table.
  const delimiter = lines.findIndex(
    (line, index) =>
      TABLE_DELIMITER.test(line) &&
      TABLE_DELIMITER_ROW.test(line) &&
      TABLE_DELIMITER.test(lines[index - 1] ?? ""),
  )
  if (delimiter < 0) return []
  const body = lines.slice(delimiter + 1)
  const end = body.findIndex((line) => line === "" || !TABLE_DELIMITER.test(line))
  return (end < 0 ? body : body.slice(0, end)).map(tableCells)
}

/** Cells of one GFM table row; see {@link feasibilityRows}. */
function tableCells(line: string): string[] {
  return line
    .replace(TABLE_EDGE_PIPES, "")
    .split(TABLE_DELIMITER)
    .map((cell) => cell.replace(TABLE_ESCAPED_PIPE, "|").replaceAll("`", "").trim())
}

/**
 * Execute approval-authorized baseline proofs on the source checkout's HEAD
 * without accepting product implementation; see {@link preflightAt}.
 * Legacy manifests without preflight checks are left to their existing task-gate policy.
 * @returns The host evidence block (header plus each command's output), or none for legacy plans.
 */
export function runPlanPreflight(
  plan: Plan,
  directory: string,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<string[]> {
  return preflightAt({ plan, directory, ref: "HEAD", clean: "checkout", log, signal })
}

/**
 * What a preflight requires clean in its source checkout: the whole checkout
 * for approval and admission, or only the plan's own record while sibling plans
 * are concurrently authored in a shared planning checkout.
 */
type CleanScope = "checkout" | "planRecord"

/** `git diff --quiet` exit status meaning the compared trees differ. */
const DIFF_DIFFERS = 1

/** One baseline preflight request against a pinned commit of a source checkout. */
interface PreflightRequest {
  plan: Plan
  /** Clean source checkout; it is never used as the proof's working directory. */
  directory: string
  /** Commit of `directory` whose tracked content the proofs run against. */
  ref: string
  clean: CleanScope
  log: (message: string) => void
  signal?: AbortSignal
  /**
   * Receives each failed proof checkout cleanup step; defaults to reporting it
   * to `log`, so a caller that silences gate output can still observe a leak.
   */
  onCleanupFailure?: CleanupFailure
}

/**
 * Run the preflight checks uncached in a fresh, hook-free disposable checkout
 * of `ref`, so ignored dependencies, build output or anything a checkout hook
 * installed in the source checkout can never stand in for the baseline the
 * authoring contract describes.
 * Throws on invalid witnesses, failed/cancelled commands, a dirty source checkout
 * or any change to the proof checkout's tracked/untracked state, its history or
 * shared repository state; ignored build output is the only permitted artifact.
 */
async function preflightAt(request: PreflightRequest): Promise<string[]> {
  const {
    plan,
    directory,
    ref,
    clean,
    log,
    signal,
    onCleanupFailure = logCheckoutCleanup(PREFLIGHT_SCOPE, log),
  } = request
  const checks = plan.preflightChecks
  if (!checks) return [] // Legacy plans remain readable and executable with configured task proofs.
  const issue = feasibilityIssue(plan)
  if (issue) throw new Error(issue)
  const recordPrefix = await planRecordPrefix(directory, plan)
  if (clean === "checkout") {
    if (!(await statusClean(directory)))
      throw new Error("feasibility checks require a clean checkout")
  } else await assertRecordPinned(directory, recordPrefix, ref)
  const recordPath = recordPrefix.slice(0, -1)
  // Feasibility witnesses must actually execute, never reuse a cached product proof.
  const fresh = checks.map((gate) => ({ ...gate, inputs: undefined }))
  const results = await isolatedCheckout(
    directory,
    ref,
    (checkout) =>
      guardSharedGitState(
        directory,
        // Each gate and preparation step fails by name when it changes project files or Git state.
        async () => {
          const gates = await runGates(fresh, checkout, log, {
            signal,
            rejectCheckoutChanges: true,
          })
          // Failing inside the checkout keeps the red gate's output ahead of any appended
          // history, branch or shared-state violation instead of hiding behind it.
          const failed = gates.find((result) => !result.passed)
          if (failed)
            throw new Error(`Plan feasibility failed before implementation:\n${failed.output}`)
          return gates
        },
        { guarded: checkout, scope: PREFLIGHT_SCOPE },
      ),
    { onCleanupFailure, scope: PREFLIGHT_SCOPE },
  )
  const header = `Preflight '${plan.slug}' (${recordPath}): ${results.length} baseline check(s) passed in a fresh checkout`
  return [[header, ...results.map((result) => result.output)].join("\n")]
}

/**
 * Require the plan record the caller validated from the working tree to be
 * exactly the record at the pinned commit: nothing staged, unstaged or
 * untracked under `recordPrefix`, and its working tree identical to `ref`
 * even if HEAD moved after `ref` was read. Paths outside the record (such as
 * a sibling plan still being authored) cannot affect a proof that runs in a
 * fresh checkout of `ref`.
 */
async function assertRecordPinned(directory: string, recordPrefix: string, ref: string) {
  const status = await gitOk(directory, [
    "--literal-pathspecs",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
    "--",
    recordPrefix,
  ])
  if (status !== "")
    throw new Error(
      `feasibility checks require a clean plan record: ${recordPrefix} has uncommitted changes`,
    )
  const diff = await git(directory, [
    "--literal-pathspecs",
    "diff",
    "--quiet",
    "--no-ext-diff",
    "--no-textconv",
    ref,
    "--",
    recordPrefix,
  ])
  if (diff.code === DIFF_DIFFERS)
    throw new Error(
      `feasibility checks require the plan record ${recordPrefix} to match the pinned commit ${ref}`,
    )
  if (diff.code !== 0) throw new Error(`plan record comparison failed: ${diff.stderr.trim()}`)
}

/**
 * Tagged admission outcome; thrown errors remain proof or record failures. A
 * ready outcome carries the host evidence blocks its preflight and execution
 * witnesses returned, so callers never reconstruct evidence from log text.
 */
export type AdmissionOutcome =
  | { kind: "ready"; evidence: string[] }
  | { kind: "nothing"; reason: string }
  | { kind: "refused"; reason: string }

/** Options shared by both admission entry points. */
export interface AdmissionOptions {
  log: (message: string) => void
  /**
   * Receives every failed proof checkout cleanup message, named by scope;
   * defaults to `log`. Preflight gate output is never logged, but its leaked
   * checkouts always reach this sink.
   */
  cleanupLog?: (message: string) => void
  signal?: AbortSignal
  modelExists?: ReadinessModelLookup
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
export type AdmissionPrecheck =
  | Exclude<AdmissionOutcome, { kind: "ready" }>
  | { kind: "proceed"; saved: Checkpoint | undefined }

/**
 * Cheap read-only admission checks that need no model and no checkout: a Git
 * repository on the configured base branch with a clean tree, completed plan
 * dependencies, and at least one runnable task. Callers order these before
 * model resolution and the multi-minute witness proof, which
 * {@link implementationAdmission} always reruns from here.
 */
export async function implementationPrecheck(
  root: string,
  plan: Plan,
  config: FactoryConfig,
): Promise<AdmissionPrecheck> {
  const refused = (reason: string): AdmissionPrecheck => ({ kind: "refused", reason })
  if (!(await isGitRepo(root))) {
    return refused(
      `refused: ${root} is not a git repository — the makina factory works inside git repositories only (it creates per-task worktrees, branches, and landings)`,
    )
  }
  const branch = await currentBranch(root)
  if (branch !== config.baseBranch) {
    return refused(
      `refused: the repository is on '${branch}' but base_branch is '${config.baseBranch}' — check out the base branch first`,
    )
  }
  if (!(await statusClean(root))) {
    return refused(
      "refused: the working tree is not clean — commit or stash before running the factory",
    )
  }
  const dependencyError = await planStatusError(root, plan.slug, plan.dependsOn)
  if (dependencyError) return refused(dependencyError)
  const saved = await loadCheckpoint(root, plan.slug)
  if ((!saved || saved.phase === "landed") && pendingTasks(plan).length === 0) {
    return {
      kind: "nothing",
      reason: `nothing to run: every task of ${plan.slug} is already done or gated`,
    }
  }
  return { kind: "proceed", saved }
}

/**
 * Shared read-only implementation admission proof; repair must not maintain a
 * weaker copy. Cheap structural checks run first, then the configured role
 * models, then the plan records, saved baseline and execution witnesses.
 */
export async function implementationAdmission(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  options: AdmissionOptions,
): Promise<AdmissionOutcome> {
  const precheck = await implementationPrecheck(root, plan, config)
  if (precheck.kind !== "proceed") return precheck
  const modelIssue = await configuredModelIssue(root, config, options.modelExists, options.signal)
  if (modelIssue) return { kind: "refused", reason: modelIssue }
  return await witnessAdmission(root, plan, config, { ...options, saved: precheck.saved })
}

/** Plan-record, saved-baseline, contract and witness proof after the cheap checks passed. */
async function witnessAdmission(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  options: AdmissionOptions & { saved: Checkpoint | undefined },
): Promise<AdmissionOutcome> {
  const refused = (reason: string): AdmissionOutcome => ({ kind: "refused", reason })
  const { saved, cleanupLog = options.log } = options
  await verifyPlanRecordReadiness(root, plan)
  const baseline = await verifiedExecutionBaseline(root, plan, config)
  if (options.requireFeasibilityForSavedRun && saved && saved.phase !== "landed") {
    const feasibilityError = feasibilityIssue(baseline.plan)
    if (feasibilityError) return refused(`refused: ${feasibilityError}`)
  }
  const issue = verificationIssue(baseline.plan, config)
  if (issue) return refused(`refused: ${issue}`)
  const executionError = executionIssue(baseline.plan, await planRecordPrefix(root, baseline.plan))
  if (executionError) return refused(`refused: ${executionError}`)
  const preflight = await preflightAt({
    plan: baseline.plan,
    directory: root,
    ref: baseline.approvalRef,
    clean: "checkout",
    log: ignoreMessage,
    signal: options.signal,
    onCleanupFailure: logCheckoutCleanup(PREFLIGHT_SCOPE, cleanupLog),
  })
  for (const block of preflight) options.log(block)
  const execution = await runExecutionChecks(root, baseline.plan, options.log, {
    signal: options.signal,
    baselineRef: baseline.ref,
    integrationBaselineRef: baseline.approvalRef,
    onCleanupFailure: logCheckoutCleanup(WITNESS_SCOPE, cleanupLog),
  })
  await baseline.unchanged()
  return { kind: "ready", evidence: [...preflight, ...execution] }
}

/**
 * Factory admission contract: a refusal or "nothing to run" message, or
 * undefined when the run may start.
 */
export async function implementationReadiness(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  options: AdmissionOptions,
): Promise<string | undefined> {
  const outcome = await implementationAdmission(root, plan, config, options)
  return outcome.kind === "ready" ? undefined : outcome.reason
}

/**
 * Prove admission even when refusal happened before a checkpoint could be
 * created. Gate output stays quiet, but every failed proof checkout cleanup is
 * appended to the returned host evidence (see {@link cleanupEvidence}).
 */
export async function verifyRepairFeasibility(
  root: string,
  slug: string,
  signal?: AbortSignal,
  modelExists?: ReadinessModelLookup,
): Promise<string[]> {
  const plan = await loadPlan(planDirPath(root, slug))
  const config = parseFactoryConfig(await readFactoryConfigText(root))
  const cleanup: string[] = []
  const note = (message: string) => cleanup.push(message)
  const outcome = await implementationAdmission(root, plan, config, {
    log: ignoreMessage,
    cleanupLog: note,
    signal,
    modelExists,
    requireFeasibilityForSavedRun: true,
  })
  if (outcome.kind === "refused") throw new Error(outcome.reason)
  const evidence = outcome.kind === "ready" ? [...outcome.evidence] : []
  evidence.push(
    ...(await replayPlanBlockers(root, plan, config, {
      signal,
      onCleanupFailure: logCheckoutCleanup(WITNESS_SCOPE, note),
    })),
  )
  return [...evidence, ...cleanupEvidence(cleanup)]
}

/**
 * One host evidence block naming every failed proof checkout cleanup step, or
 * none; cleanup failures never change a proof's outcome but must stay visible.
 */
function cleanupEvidence(messages: string[]): string[] {
  if (messages.length === 0) return []
  return [`Disposable checkout cleanup failed (proof results unchanged):\n${messages.join("\n")}`]
}

/**
 * Planning workers may be concurrent; pin the committed plan by OID, run its
 * preflight in a fresh checkout of that commit and its execution witnesses
 * against the same commit, and deliver only host evidence to review. Only this
 * plan's record must be clean and match the pinned commit: sibling plans'
 * uncommitted authoring cannot affect the fresh-checkout proof, and the
 * planning run still requires the whole checkout clean before approval.
 */
export async function verifyPlanningExecution(
  root: string,
  plan: Plan,
  signal?: AbortSignal,
): Promise<string[]> {
  // Without preflight_checks preflightAt would skip the record pin and the
  // witnesses would prove readiness without feasibility evidence.
  const issue = feasibilityIssue(plan)
  if (issue) throw new Error(issue)
  const oid = await revParse(root, "HEAD")
  const cleanup: string[] = []
  const note = (message: string) => cleanup.push(message)
  const evidence = await preflightAt({
    plan,
    directory: root,
    ref: oid,
    clean: "planRecord",
    log: ignoreMessage,
    signal,
    onCleanupFailure: logCheckoutCleanup(PREFLIGHT_SCOPE, note),
  })
  evidence.push(
    ...(await runExecutionChecks(root, plan, ignoreMessage, {
      signal,
      baselineRef: oid,
      integrationBaselineRef: oid,
      onCleanupFailure: logCheckoutCleanup(WITNESS_SCOPE, note),
    })),
  )
  return [...evidence, ...cleanupEvidence(cleanup)]
}
