/** Validates a planning batch's plans against its agreed scope, and the static issues a newly authored plan must not have. */
import { compareCodeUnits } from "./compare.ts"
import { loadFactoryConfig } from "./config.ts"
import { type ExecutionBaselineOptions, executionBaselineIssues } from "./executionBaseline.ts"
import { executionIssue, planRecordPrefix } from "./executionContract.ts"
import { feasibilityIssue } from "./feasibilitySection.ts"
import { diffNameOnly } from "./gitStatus.ts"
import { validatePlan } from "./plan.ts"
import { verificationIssue } from "./planChecks.ts"
import type { PlanningRecord } from "./planningTypes.ts"
import { planDirPath, planRecordDir } from "./planPaths.ts"
import { gatedTaskIssue } from "./planTask.ts"
import { executionPathVariables } from "./runShell.ts"
import { readPlanStatusMarker } from "./status.ts"
import { toolchainIssues } from "./toolchains.ts"
import type { FactoryConfig, Plan } from "./types.ts"

/** Whether every path lies inside one of the batch's assigned plan directories. */
function confinedToBatchPlans(record: PlanningRecord, paths: readonly string[]): boolean {
  return paths.every((path) =>
    record.plans.some((plan) => path.startsWith(`${planRecordDir(plan.slug)}/`)),
  )
}

/** Order-insensitive equality of two plan dependency lists. */
function sameDependencies(left: readonly string[], right: readonly string[]): boolean {
  return (
    JSON.stringify([...left].sort(compareCodeUnits)) ===
    JSON.stringify([...right].sort(compareCodeUnits))
  )
}

/**
 * Validate every plan plus the cross-plan DAG against the agreed batch scope.
 * @param stagedSquash Set only for approval's staged squash merge before its commit:
 * it skips the base..HEAD branch-diff confinement (the caller already confined the
 * staged paths) and passes no checkout to initialPlanningIssues, so planRecordPrefix
 * fixture ownership and executionBaselineIssues are not judged against an
 * uncommitted index; the approval commit then carries exactly the staged files that were validated.
 */
async function validatePlanningRecord(record: PlanningRecord, stagedSquash = false): Promise<void> {
  const config = await loadFactoryConfig(record.root)
  await Promise.all(
    record.plans.map(async (brief) => {
      const { plan, issues } = await validatePlan(planDirPath(record.directory, brief.slug))
      if (!plan) {
        throw new Error(`invalid plan ${brief.slug}: ${issues.join("; ")}`)
      }
      // The second approval check runs on a staged squash merge before its commit, and the
      // commit is then required to carry exactly the reviewed plan trees.
      let choice3: string | undefined
      if (stagedSquash) {
        choice3 = undefined
      } else {
        choice3 = record.directory
      }
      const initialIssues = await initialPlanningIssues(plan, config, choice3)
      if (initialIssues.length > 0) {
        throw new Error(initialIssues.join("\n"))
      }
      if (!sameDependencies(plan.dependsOn, brief.dependsOn)) {
        throw new Error(`plan dependencies changed: ${brief.slug}`)
      }
    }),
  )
  if (stagedSquash) {
    return
  }
  const paths = await diffNameOnly(record.directory, [record.baseOid, "HEAD"])
  if (!confinedToBatchPlans(record, paths)) {
    throw new Error("planning branch changed files outside its assigned plans")
  }
}

/**
 * Authoring cannot fabricate execution progress or pre-complete future
 * implementation: a new plan's state must be untouched, and it must have none of
 * the {@link authoredPlanIssues}, returned in one pass instead of one per authoring round.
 */
async function initialPlanningIssues(
  plan: Plan,
  config?: FactoryConfig,
  root?: string,
): Promise<string[]> {
  const issues: string[] = []
  if (
    plan.status !== "todo" ||
    plan.tasks.some((task) => task.status !== "todo" || task.mergedAs)
  ) {
    issues.push(`new plan ${plan.slug} must have todo tasks and no landing evidence`)
  }
  if ((await readPlanStatusMarker(plan.dir)) !== "todo") {
    issues.push(`new plan ${plan.slug} STATUS.md must declare status: todo`)
  }
  issues.push(...(await authoredPlanIssues(plan, config, root)))
  return [...new Set(issues)]
}

/**
 * The static issues approval refuses an authored plan for whatever its progress, shared with
 * `makina_validate_plan`: declared plan and task checks, no gated task, the feasibility section,
 * the execution route, verification authority and the toolchains on the login `PATH`. When the
 * checkout is supplied, also reject execution-witness sources and fixtures that do not exist at
 * the baseline they claim to prove.
 */
async function authoredPlanIssues(
  plan: Plan,
  config?: FactoryConfig,
  root?: string,
  baseline: Pick<ExecutionBaselineOptions, "allowPlanWorkingTree"> = {},
): Promise<string[]> {
  const issues: string[] = []
  if (!plan.checks?.length) {
    issues.push(`plan ${plan.slug} PLAN.md must declare integration checks in frontmatter`)
  }
  const gated = gatedTaskIssue(plan)
  if (gated) {
    issues.push(gated)
  }
  const missing = plan.tasks.find((task) => !task.checks?.length)
  if (missing) {
    issues.push(
      `task '${missing.id}' must declare approved lightweight checks in frontmatter; shell access is unavailable to developers/reviewers`,
    )
  }
  const feasibility = feasibilityIssue(plan)
  if (feasibility) {
    issues.push(feasibility)
  }
  // With a checkout, judge fixture ownership where the record actually lives.
  let choice4: string | undefined
  if (root) {
    choice4 = await planRecordPrefix(root, plan)
  } else {
    choice4 = undefined
  }
  const execution = executionIssue(plan, choice4)
  if (execution) {
    issues.push(execution)
  }
  if (root) {
    issues.push(...(await executionBaselineIssues(root, plan, baseline)))
  }
  let verification: string | undefined
  if (config) {
    verification = verificationIssue(plan, config)
  } else {
    verification = undefined
  }
  if (verification) {
    issues.push(verification)
  }
  // The login PATH roles and gates use, so a declared toolchain resolves where the run will need it.
  issues.push(...(await toolchainIssues(plan, config, await executionPathVariables())))
  return [...new Set(issues)]
}

export {
  authoredPlanIssues,
  confinedToBatchPlans,
  initialPlanningIssues,
  sameDependencies,
  validatePlanningRecord,
}
