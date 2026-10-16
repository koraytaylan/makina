import { join } from "node:path"
import { loadCheckpoint } from "./checkpoint.ts"
import { parseFactoryConfig, readFactoryConfigText } from "./config.ts"
import { runGates } from "./gates.ts"
import { revParse, statusClean } from "./git.ts"
import { loadPlan } from "./plan.ts"
import { verificationIssue } from "./planChecks.ts"
import type { Plan } from "./types.ts"

const FEASIBILITY_SECTION = /^## Feasibility\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/mu
const TABLE_COLUMNS = 4
const TABLE_HEADER_ROWS = 2
const TABLE_DELIMITER = /(?<!\\)\|/u

/** Every runnable packet needs a source-backed compatibility witness, not an escape hatch. */
export function feasibilityIssue(plan: Plan): string | undefined {
  if (!plan.preflightChecks?.length) {
    return `plan ${plan.slug} must declare baseline-only preflight_checks before it can be called implementation-ready`
  }
  const section = FEASIBILITY_SECTION.exec(plan.architecture)?.[1] ?? ""
  const rows = section
    .split("\n")
    .filter((line) => line.trim().startsWith("|"))
    .map((line) =>
      line
        .trim()
        .slice(1, -1)
        .split(TABLE_DELIMITER)
        .map((cell) => cell.trim().replaceAll("`", "")),
    )
  for (const task of plan.tasks.filter((candidate) => !candidate.gated)) {
    const matches = rows.slice(TABLE_HEADER_ROWS).filter((candidate) => candidate[0] === task.id)
    const row = matches[0]
    if (matches.length !== 1 || !row || row.length !== TABLE_COLUMNS || row.some((cell) => !cell)) {
      return `ARCHITECTURE.md ## Feasibility must cover task '${task.id}' exactly once: task | constraints and sources | compatibility witness | preflight check`
    }
    if (!plan.preflightChecks.some((check) => check.name === row[3])) {
      return `task '${task.id}' feasibility witness names an unavailable preflight check '${row[3]}'`
    }
  }
  return undefined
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
  const results = await runGates(plan.preflightChecks, directory, log, signal)
  if (!(await statusClean(directory)) || (await revParse(directory, "HEAD")) !== head) {
    throw new Error("feasibility proof changed the checkout; nothing can be approved or dispatched")
  }
  const failed = results.find((result) => !result.passed)
  if (failed) throw new Error(`Plan feasibility failed before implementation:\n${failed.output}`)
}

/** Saved-state consistency is insufficient: repair must also prove every pending packet is feasible. */
export async function verifyRepairFeasibility(
  root: string,
  slug: string,
  signal?: AbortSignal,
): Promise<void> {
  const checkpoint = await loadCheckpoint(root, slug)
  if (!checkpoint || checkpoint.phase === "landed") return
  const plan = await loadPlan(join(root, checkpoint.planDir))
  const issue = feasibilityIssue(plan)
  if (issue) throw new Error(issue)
  const proofIssue = verificationIssue(plan, parseFactoryConfig(await readFactoryConfigText(root)))
  if (proofIssue) throw new Error(proofIssue)
  await runPlanPreflight(plan, root, () => undefined, signal)
}
