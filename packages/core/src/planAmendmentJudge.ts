/** Judges a staged plan-record amendment against the host rules, then commits it: the record must record itself, keep its copies, load and keep the task set. */
import { join } from "node:path"
import { compareCodeUnits } from "./compare.ts"
import { errorMessage } from "./errorMessage.ts"
import { git, gitOk, LITERAL_PATHSPECS } from "./git.ts"
import { hasStagedChanges } from "./gitStatus.ts"
import { loadPlan } from "./plan.ts"
import { amendmentBoundary, movedCheckout } from "./planAmendmentBoundary.ts"
import type { AmendmentScope } from "./planAmendmentEscalation.ts"
import { type RecordCopies, staleRecordCopies } from "./planAmendmentRecordCopies.ts"
import { pendingTasks } from "./planChecks.ts"
import { doneWhenProofIssues } from "./planDoneWhenProof.ts"
import { planAuthorizationRelPath } from "./planPaths.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { hostConfigurationTouchIssues, juniorTaskIssues } from "./planTaskGrain.ts"
import { executionPathVariables } from "./runShell.ts"
import { toolchainIssues } from "./toolchains.ts"
import type { FactoryConfig, Plan } from "./types.ts"

/**
 * Stage and judge the architect's plan-record change and its `copies` without
 * committing them: undefined when the record did not change, the amended plan
 * when it may be committed, or why it is refused, with the plan record and its
 * copies already restored to their approved state. A change must record
 * itself in the authorization record, keep every tracked copy matching, load,
 * and keep the run's task set.
 */
async function judgeStagedAmendment(
  scope: AmendmentScope,
  copies: RecordCopies,
): Promise<{ plan: Plan } | { rejected: string } | undefined> {
  const { deps, integrationWorktree } = scope
  const { plan } = deps
  const paths = [...copies.keys()]
  if (!(await stagePlanAmendment(integrationWorktree, plan.relPath, paths))) {
    await restoreRecordCopies(integrationWorktree, paths)
    return undefined
  }
  const rejected =
    (await unrecordedAmendment(integrationWorktree, plan.relPath)) ??
    (await staleRecordCopies(integrationWorktree, plan.relPath, copies))
  if (rejected !== undefined) {
    await discardStagedAmendment(integrationWorktree, plan.relPath, paths)
    return { rejected }
  }
  const amended = await loadAmendedPlan(integrationWorktree, plan, deps.config)
  if ("rejected" in amended) {
    await discardStagedAmendment(integrationWorktree, plan.relPath, paths)
  }
  return amended
}

/** Restore the plan record and its record copies to the approved revision. */
async function discardStagedAmendment(
  worktree: string,
  planRelPath: string,
  copies: string[],
): Promise<void> {
  await restorePlanRecord(worktree, planRelPath)
  await restoreRecordCopies(worktree, copies)
}

/**
 * Why the architect's finished first turn would be refused for a reason it can
 * still correct in the same session (an unrecorded, unloadable or task-set
 * changing amendment, or a stale record copy), with the refused edit already
 * discarded; undefined when settlement may judge it as is. A moved checkout or
 * an edit outside the plan record and its copies is a boundary violation that
 * settlement discards without a second turn.
 */
async function correctableRejection(scope: AmendmentScope): Promise<string | undefined> {
  const { deps, integrationWorktree, before } = scope
  if (await movedCheckout(integrationWorktree, before)) {
    return undefined
  }
  const boundary = await amendmentBoundary(integrationWorktree, deps.plan.relPath)
  if ("violation" in boundary) {
    return undefined
  }
  const judged = await judgeStagedAmendment(scope, boundary.copies)
  if (judged === undefined || !("rejected" in judged)) {
    return undefined
  }
  return judged.rejected
}

/**
 * Load the staged amended record as the run's new contract. An amendment may
 * change criteria, checks, setup and touches, but never which tasks exist or
 * which of them run: the checkpoint's task records, landings and completion
 * roll-up are keyed by that set, so a changed set fails closed.
 */
async function loadAmendedPlan(
  worktree: string,
  previous: Plan,
  config: FactoryConfig,
): Promise<{ plan: Plan } | { rejected: string }> {
  let amended: Plan
  try {
    amended = await loadPlan(join(worktree, previous.relPath))
  } catch (error) {
    return {
      rejected: `the amended plan record does not load (${errorMessage(error)}), so the amendment was discarded uncommitted`,
    }
  }
  amended.relPath = previous.relPath
  const changes = taskSetChanges(previous, amended)
  if (changes.length > 0) {
    return {
      rejected: `the amendment changed the plan's task set (${changes.join("; ")}), which only a stopped-run repair may change, so it was discarded uncommitted`,
    }
  }
  // An amendment may add a toolchain a blocked role needs, so what it adds must serve the run; a
  // problem the approved plan already had is not the amendment's, and never blocks it.
  const variables = await executionPathVariables()
  const approved = new Set(await toolchainIssues(previous, config, variables))
  const toolchains = (await toolchainIssues(amended, config, variables)).filter(
    (issue) => !approved.has(issue),
  )
  if (toolchains.length > 0) {
    return {
      rejected: `the amended plan's toolchains cannot serve the run (${toolchains.join("; ")}), so the amendment was discarded uncommitted`,
    }
  }
  // The same rule for a criterion the amendment wrote: a command no approved check runs can
  // never be proved, so the task it was meant to unblock would spend its budgets again.
  const provable = new Set(doneWhenProofIssues(pendingTasks(previous), previous, config.gates))
  const unproved = doneWhenProofIssues(pendingTasks(amended), amended, config.gates).filter(
    (issue) => !provable.has(issue),
  )
  if (unproved.length > 0) {
    return {
      rejected: `the amended plan names a proof the host cannot run (${unproved.join("; ")}), so the amendment was discarded uncommitted`,
    }
  }
  // An amendment may never leave a pending task past the bounds implementation admission holds
  // it to: the run would continue, and its next resume would be refused until a repair shrank it.
  const bounded = new Set(juniorTaskIssues(pendingTasks(previous)).map(withoutCounts))
  const outgrown = juniorTaskIssues(pendingTasks(amended)).filter(
    (issue) => !bounded.has(withoutCounts(issue)),
  )
  if (outgrown.length > 0) {
    return {
      rejected: `the amended plan leaves a pending task past the junior-task bounds a resume of this run is admitted against (${outgrown.join("; ")}); an amendment cannot split a task, so state the amendment within the bounds or leave the record unchanged and report that the task needs a stopped-run repair to split it; the amendment was discarded uncommitted`,
    }
  }
  // No role changes host configuration, so an amendment may not hand a pending task such a touch; one the
  // approved task already had is not the amendment's.
  const configured = new Set(hostConfigurationTouchIssues(pendingTasks(previous)))
  const unchangeable = hostConfigurationTouchIssues(pendingTasks(amended)).filter(
    (issue) => !configured.has(issue),
  )
  if (unchangeable.length > 0) {
    return {
      rejected: `the amended plan gives a pending task host configuration to change (${unchangeable.join("; ")}); no factory role changes it, so leave it out of the amendment or report that a person must make that change; the amendment was discarded uncommitted`,
    }
  }
  return { plan: amended }
}

/** A bound issue without its measured counts, so a packet already past a bound is not a new issue when its size changes. */
function withoutCounts(issue: string): string {
  return issue.replaceAll(/\d+/gu, "#")
}

/** How `amended` changes `previous`'s slug, task ids or gated tasks, naming every affected id. */
function taskSetChanges(previous: Plan, amended: Plan): string[] {
  const ids = (plan: Plan, gated?: boolean): Set<string> =>
    new Set(
      plan.tasks
        .filter((task) => gated === undefined || task.gated === gated)
        .map((task) => task.id),
    )
  const listed = (label: string, from: Set<string>, without: Set<string>): string[] => {
    const missing = [...from].filter((id) => !without.has(id)).toSorted(compareCodeUnits)
    if (missing.length === 0) {
      return []
    }
    return [`${label} ${missing.join(", ")}`]
  }
  const changes: string[] = []
  if (amended.slug !== previous.slug) {
    changes.push(`renamed the plan ${previous.slug} to ${amended.slug}`)
  }
  return [
    ...changes,
    ...listed("removed or renamed task(s)", ids(previous), ids(amended)),
    ...listed("added task(s)", ids(amended), ids(previous)),
    ...listed("newly gated task(s)", ids(amended, true), ids(previous, true)),
    ...listed("newly runnable task(s)", ids(amended, false), ids(previous, false)),
  ]
}
/**
 * Stage the architect's plan-record change with its record copies and report
 * whether the plan record itself changed.
 */
async function stagePlanAmendment(
  worktree: string,
  planRelPath: string,
  copies: string[],
): Promise<boolean> {
  await gitOk(worktree, [LITERAL_PATHSPECS, "add", "-A", "--", planRelPath, ...copies])
  return await hasStagedChanges(worktree, planRelPath)
}

/** Restore tracked record copies, in the index and the working tree, to the approved revision. */
async function restoreRecordCopies(worktree: string, copies: string[]): Promise<void> {
  if (copies.length === 0) {
    return
  }
  await gitOk(worktree, [LITERAL_PATHSPECS, "checkout", "--no-overlay", "HEAD", "--", ...copies])
}

/**
 * Why a staged amendment is silent, or nothing when it records itself: the
 * authorization record must be part of the staged change and stay non-blank,
 * so no plan requirement changes without its recorded basis.
 */
async function unrecordedAmendment(
  worktree: string,
  planRelPath: string,
): Promise<string | undefined> {
  const authorization = planAuthorizationRelPath(planRelPath)
  if (!(await hasStagedChanges(worktree, authorization))) {
    return `the architect changed the plan record without recording the amendment in ${authorization}, so the amendment was discarded uncommitted`
  }
  const recorded = await git(worktree, ["show", `:${authorization}`])
  if (recorded.code === 0 && recorded.stdout.trim() !== "") {
    return undefined
  }
  return `the architect left the authorization record ${authorization} blank or removed, so the amendment was discarded uncommitted`
}

/** Commit the staged, validated plan-record amendment and its record copies. */
async function commitPlanAmendment(
  worktree: string,
  paths: string[],
  message: string,
): Promise<void> {
  await gitOk(worktree, [LITERAL_PATHSPECS, "commit", "--only", "-m", message, "--", ...paths])
}

export { commitPlanAmendment, correctableRejection, judgeStagedAmendment }
