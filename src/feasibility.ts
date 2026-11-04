import { join } from "node:path"
import { loadCheckpoint } from "./checkpoint.ts"
import { BASE_BRANCH_CONFIG_KEY } from "./commandText.ts"
import { loadFactoryConfig } from "./config.ts"
import { MODEL_ROLES, type ModelRole } from "./configModels.ts"
import { errorMessage } from "./errorMessage.ts"
import { executionIssue, planRecordPrefix } from "./executionContract.ts"
import { lstatIfPresent } from "./fsPath.ts"
import {
  type CleanupFailure,
  currentBranch,
  git,
  gitOk,
  revParse,
  statusClean,
  tryRepositoryRoot,
} from "./git.ts"
import {
  guardedCheckout,
  logCheckoutCleanup,
  prove,
  replayPlanBlockers,
  runExecutionChecks,
  WITNESS_SCOPE,
} from "./lifecycle.ts"
import { noop } from "./noop.ts"
import { juniorTaskIssues, loadPlan } from "./plan.ts"
import { pendingTasks, verificationIssue } from "./planChecks.ts"
import { planDirPath } from "./planPaths.ts"
import { verifyPlanRecordReadiness } from "./planRecord.ts"
import { verifiedExecutionBaseline } from "./recover.ts"
import type { ModelGrammar } from "./sessionShapes.ts"
import { planStatusError, unfinishedDependencyEvidence } from "./status.ts"
import type { Checkpoint, FactoryConfig, Plan, Task } from "./types.ts"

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
type ReadinessModelLookup = (model: string, root: string, signal?: AbortSignal) => Promise<boolean>

/**
 * Refusal for a factory.toml role model the host catalog lacks; every admission
 * path names the entry with this wording and never substitutes another model.
 */
function configuredModelRefusal(role: ModelRole, value: string, grammar: ModelGrammar): string {
  return grammar.unavailable(role, value)
}

/** Host inputs of a configured-model check: the grammar that words a refusal and the catalog lookup. */
interface ModelIssueOptions {
  readonly grammar: ModelGrammar
  readonly modelExists?: ReadinessModelLookup
  readonly signal?: AbortSignal
}

/**
 * The refusal for the first configured role model, in {@link MODEL_ROLES}
 * order, that the host catalog lacks; unset roles are not looked up and no
 * lookup means no refusal. `signal` reaches every catalog lookup, so a stop
 * cancels in-flight requests and rejects with the abort reason, never a refusal.
 */
async function configuredModelIssue(
  root: string,
  config: FactoryConfig,
  { grammar, modelExists, signal }: ModelIssueOptions,
): Promise<string | undefined> {
  if (!modelExists) {
    return undefined
  }
  signal?.throwIfAborted()
  const invalidRole = (
    await Promise.all(
      MODEL_ROLES.map(async (role) => {
        const value = config.models[role]
        if (!value) {
          return
        }
        if (await modelExists(value, root, signal)) {
          return
        }
        return { role, value }
      }),
    )
  ).find((result) => result !== undefined)
  signal?.throwIfAborted()
  return invalidRole && configuredModelRefusal(invalidRole.role, invalidRole.value, grammar)
}

/** Every runnable packet needs a source-backed compatibility witness, not an escape hatch. */
function feasibilityIssue(plan: Plan): string | undefined {
  if (!plan.preflightChecks?.length) {
    return `plan ${plan.slug} must declare baseline-only preflight_checks before it can be called implementation-ready`
  }
  const section = FEASIBILITY_SECTION.exec(plan.architecture)?.[1] ?? ""
  const rows = feasibilityRows(section)
  for (const task of pendingTasks(plan)) {
    const matches = rows.filter((candidate) => candidate[0] === task.id)
    const [row] = matches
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
  if (!stale) {
    return undefined
  }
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
  if (delimiter < 0) {
    return []
  }
  const body = lines.slice(delimiter + 1)
  const end = body.findIndex((line) => line === "" || !TABLE_DELIMITER.test(line))
  let choice: string[]
  if (end < 0) {
    choice = body
  } else {
    choice = body.slice(0, end)
  }
  return choice.map(tableCells)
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
function runPlanPreflight(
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
  if (!checks) {
    return [] // Legacy plans remain readable and executable with configured task proofs.
  }
  const issue = feasibilityIssue(plan)
  if (issue) {
    throw new Error(issue)
  }
  const recordPrefix = await planRecordPrefix(directory, plan)
  if (clean === "checkout") {
    if (!(await statusClean(directory))) {
      throw new Error("feasibility checks require a clean checkout")
    }
  } else {
    await assertRecordPinned(directory, recordPrefix, ref)
  }
  const recordPath = recordPrefix.slice(0, -1)
  const results = await guardedCheckout(
    directory,
    ref,
    // Each gate and preparation step fails by name when it changes project files or Git state.
    // Failing inside the checkout keeps the red gate's output ahead of any appended
    // history, branch or shared-state violation instead of hiding behind it.
    (checkout) =>
      prove(checks, checkout, log, {
        signal,
        rejectCheckoutChanges: true,
        failure: "Plan feasibility failed before implementation",
      }),
    { onCleanupFailure, scope: PREFLIGHT_SCOPE },
  )
  const header = `Preflight '${plan.slug}' (${recordPath}): ${results.length} baseline check(s) passed in a fresh checkout`
  return [[header, ...results].join("\n")]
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
  if (status !== "") {
    throw new Error(
      `feasibility checks require a clean plan record: ${recordPrefix} has uncommitted changes`,
    )
  }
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
  if (diff.code === DIFF_DIFFERS) {
    throw new Error(
      `feasibility checks require the plan record ${recordPrefix} to match the pinned commit ${ref}`,
    )
  }
  if (diff.code !== 0) {
    throw new Error(`plan record comparison failed: ${diff.stderr.trim()}`)
  }
}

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
  | Exclude<AdmissionOutcome, { kind: "ready" }>
  | { kind: "proceed"; saved: Checkpoint | undefined }

/**
 * Cheap read-only admission checks that need no model and no checkout: a Git
 * repository on the configured base branch with a clean tree, completed plan
 * dependencies, and at least one runnable task. Callers order these before
 * model resolution and the multi-minute witness proof, which
 * {@link implementationAdmission} always reruns from here.
 */
async function implementationPrecheck(
  root: string,
  plan: Plan,
  config: FactoryConfig,
): Promise<AdmissionPrecheck> {
  const refused = (reason: string): AdmissionPrecheck => ({
    kind: "refused",
    reason,
    repairable: false,
  })
  if ((await tryRepositoryRoot(root)) === undefined) {
    return refused(
      `refused: ${root} is not a git repository — the makina factory works inside git repositories only (it creates per-task worktrees, branches, and landings)`,
    )
  }
  const branch = await currentBranch(root)
  if (branch !== config.baseBranch) {
    return refused(
      `refused: the repository is on '${branch}' but ${BASE_BRANCH_CONFIG_KEY} is '${config.baseBranch}' — check out the base branch first`,
    )
  }
  if (!(await statusClean(root))) {
    return refused(
      "refused: the working tree is not clean — commit or stash before running the factory",
    )
  }
  const dependencyError = await planStatusError(root, plan.slug, plan.dependsOn)
  if (dependencyError) {
    return refused(dependencyError)
  }
  const bounds = await juniorBoundIssues(root, pendingTasks(plan))
  if (bounds.length > 0) {
    return {
      kind: "refused",
      reason: `refused: pending tasks exceed the junior-task bounds: ${bounds.join("; ")}; re-plan them as smaller tasks with exact file touches`,
      repairable: true,
    }
  }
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

/** Host inputs of a repair feasibility check: cancellation, the catalog lookup and the grammar. */
interface RepairFeasibilityOptions {
  readonly signal?: AbortSignal
  readonly modelExists?: ReadinessModelLookup
  readonly modelGrammar: ModelGrammar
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

/** Plan-record, saved-baseline, contract and witness proof after the cheap checks passed. */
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
  const preflight = await preflightAt({
    plan: baseline.plan,
    directory: root,
    ref: baseline.approvalRef,
    clean: "checkout",
    log: noop,
    signal: options.signal,
    onCleanupFailure: logCheckoutCleanup(PREFLIGHT_SCOPE, cleanupLog),
  })
  for (const block of preflight) {
    options.log(block)
  }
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
  { signal, modelExists, modelGrammar }: RepairFeasibilityOptions,
): Promise<string[]> {
  const plan = await loadPlan(planDirPath(root, slug))
  const waiting = await unfinishedDependencyEvidence(root, plan.slug, plan.dependsOn)
  if (waiting) {
    return [waiting]
  }
  const config = await loadFactoryConfig(root)
  return await withCleanupEvidence(async (note) => {
    const outcome = await implementationAdmission(root, plan, config, {
      log: noop,
      cleanupLog: note,
      signal,
      modelExists,
      modelGrammar,
      requireFeasibilityForSavedRun: true,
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
      onCleanupFailure: logCheckoutCleanup(PREFLIGHT_SCOPE, note),
    })
    evidence.push(
      ...(await runExecutionChecks(root, plan, noop, {
        signal,
        baselineRef: oid,
        integrationBaselineRef: oid,
        onCleanupFailure: logCheckoutCleanup(WITNESS_SCOPE, note),
      })),
    )
    return evidence
  })
}

export type {
  AdmissionOptions,
  AdmissionOutcome,
  AdmissionPrecheck,
  ReadinessModelLookup,
  RepairFeasibilityOptions,
}
export {
  configuredModelIssue,
  configuredModelRefusal,
  feasibilityIssue,
  implementationAdmission,
  implementationPrecheck,
  runPlanPreflight,
  verifyPlanningExecution,
  verifyRepairFeasibility,
}
