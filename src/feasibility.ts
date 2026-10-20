import { join } from "node:path"
import { loadCheckpoint } from "./checkpoint.ts"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { executionIssue, pendingTasks, planRecordPrefix } from "./executionContract.ts"
import { runGates } from "./gates.ts"
import { currentBranch, isGitRepo, revParse, statusClean } from "./git.ts"
import { isolatedCheckout, replayPlanBlockers, runExecutionChecks } from "./lifecycle.ts"
import { loadPlan } from "./plan.ts"
import { verificationIssue } from "./planChecks.ts"
import { verifiedExecutionBaseline } from "./recover.ts"
import { verifyPlanRecordReadiness } from "./repair.ts"
import { planStatusError } from "./status.ts"
import type { FactoryConfig, Plan } from "./types.ts"

const FEASIBILITY_SECTION = /^## Feasibility\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/mu
const TABLE_COLUMNS = 4
const TABLE_HEADER_ROWS = 2
const TABLE_DELIMITER = /(?<!\\)\|/u
const TABLE_EDGE_PIPES = /^\||(?<!\\)\|$/gu

/** Optional host catalog lookup; it never selects a replacement model. */
export type ReadinessModelLookup = (model: string, root: string) => Promise<boolean>

async function configuredModelIssue(
  root: string,
  config: FactoryConfig,
  modelExists?: ReadinessModelLookup,
): Promise<string | undefined> {
  if (!modelExists) return undefined
  const roles = ["orchestrator", "developer", "reviewer", "architect"] as const
  const invalidRole = (
    await Promise.all(
      roles.map(async (role) => {
        const value = config.models[role]
        if (!value) return
        return (await modelExists(value, root)) ? undefined : { role, value }
      }),
    )
  ).find((result) => result !== undefined)
  if (invalidRole) {
    return `refused: factory.toml models.${invalidRole.role} = "${invalidRole.value}" is not an available model in this opencode — fix or remove it; the factory never substitutes a model on its own`
  }
  return undefined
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

/** Data rows of the feasibility table; GFM allows a row to omit its trailing pipe. */
function feasibilityRows(section: string): string[][] {
  return section
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|"))
    .slice(TABLE_HEADER_ROWS)
    .map((line) =>
      line
        .replace(TABLE_EDGE_PIPES, "")
        .split(TABLE_DELIMITER)
        .map((cell) => cell.trim().replaceAll("`", "")),
    )
}

/**
 * Execute approval-authorized baseline proofs without accepting product implementation.
 * Legacy manifests without preflight checks are left to their existing task-gate policy.
 * Throws on invalid witnesses, failed/cancelled commands, dirty inputs or checkout mutation;
 * proof artifacts may be ignored build output, never project-file or HEAD changes.
 */
export async function runPlanPreflight(
  plan: Plan,
  directory: string,
  log: (message: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!plan.preflightChecks) return // Legacy plans remain readable and executable with configured task proofs.
  const issue = feasibilityIssue(plan)
  if (issue) throw new Error(issue)
  if (!(await statusClean(directory)))
    throw new Error("feasibility checks require a clean checkout")
  const head = await revParse(directory, "HEAD")
  const results = await runGates(plan.preflightChecks, directory, log, { signal })
  if (!(await statusClean(directory)) || (await revParse(directory, "HEAD")) !== head) {
    throw new Error("feasibility proof changed the checkout; nothing can be approved or dispatched")
  }
  const failed = results.find((result) => !result.passed)
  if (failed) throw new Error(`Plan feasibility failed before implementation:\n${failed.output}`)
}

/** Shared read-only implementation admission proof; repair must not maintain a weaker copy. */
export async function implementationReadiness(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  options: {
    log: (message: string) => void
    signal?: AbortSignal
    modelExists?: ReadinessModelLookup
    requireFeasibility?: boolean
  },
): Promise<string | undefined> {
  const modelIssue = await configuredModelIssue(root, config, options.modelExists)
  if (modelIssue) return modelIssue
  if (!(await isGitRepo(root))) {
    return `refused: ${root} is not a git repository — the makina factory works inside git repositories only (it creates per-task worktrees, branches, and landings)`
  }
  const branch = await currentBranch(root)
  if (branch !== config.baseBranch) {
    return `refused: the repository is on '${branch}' but base_branch is '${config.baseBranch}' — check out the base branch first`
  }
  if (!(await statusClean(root))) {
    return "refused: the working tree is not clean — commit or stash before running the factory"
  }
  const dependencyError = await planStatusError(root, plan.slug, plan.dependsOn)
  if (dependencyError) return dependencyError
  const saved = await loadCheckpoint(root, plan.slug)
  if (
    (!saved || saved.phase === "landed") &&
    plan.tasks.filter((task) => !task.gated).every((task) => task.status === "done")
  ) {
    return `nothing to run: every task of ${plan.slug} is already done or gated`
  }
  await verifyPlanRecordReadiness(root, plan)
  const baseline = await verifiedExecutionBaseline(root, plan, config)
  if (options.requireFeasibility && saved && saved.phase !== "landed") {
    const feasibilityError = feasibilityIssue(baseline.plan)
    if (feasibilityError) return `refused: ${feasibilityError}`
  }
  const issue = verificationIssue(baseline.plan, config)
  if (issue) return `refused: ${issue}`
  const executionError = executionIssue(baseline.plan, await planRecordPrefix(root, baseline.plan))
  if (executionError) return `refused: ${executionError}`
  await runPlanPreflight(baseline.plan, root, options.log, options.signal)
  await runExecutionChecks(root, baseline.plan, options.log, {
    signal: options.signal,
    baselineRef: baseline.ref,
    integrationBaselineRef: baseline.approvalRef,
  })
  await baseline.unchanged()
  return undefined
}

/** Prove admission even when refusal happened before a checkpoint could be created. */
export async function verifyRepairFeasibility(
  root: string,
  slug: string,
  signal?: AbortSignal,
  modelExists?: ReadinessModelLookup,
): Promise<string[]> {
  const plan = await loadPlan(join(root, "docs", "plans", slug))
  const config = parseFactoryConfig(await readFactoryConfigText(root))
  const evidence: string[] = []
  const refusal = await implementationReadiness(root, plan, config, {
    log: (line) => {
      if (line.startsWith("Execution '")) evidence.push(line)
    },
    signal,
    modelExists,
    requireFeasibility: true,
  })
  if (refusal && !refusal.startsWith("nothing to run:")) throw new Error(refusal)
  evidence.push(...(await replayPlanBlockers(root, plan, config, signal)))
  return evidence
}

/** Planning workers may be concurrent; run the committed plan's proofs in isolation and deliver host evidence to review. */
export async function verifyPlanningExecution(
  root: string,
  plan: Plan,
  signal?: AbortSignal,
): Promise<string[]> {
  const evidence: string[] = []
  await isolatedCheckout(root, "HEAD", async (directory) => {
    const relPath = (await planRecordPrefix(root, plan)).slice(0, -1)
    const isolated = { ...plan, dir: join(directory, relPath), relPath }
    await runPlanPreflight(isolated, directory, (line) => evidence.push(line), signal)
    evidence.push(...(await runExecutionChecks(directory, isolated, () => undefined, { signal })))
  })
  return evidence
}
