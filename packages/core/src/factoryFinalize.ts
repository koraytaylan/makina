import { join } from "node:path"
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { deliverCompletedPlan } from "./factoryDelivery.ts"
import { runFinalGates } from "./factoryFinalGates.ts"
import { assertAcceptedPlanHead, assertLandingBase, landCompletedPlan } from "./factoryLanding.ts"
import { stoppedReport } from "./factoryReport.ts"
import { gateMilestones } from "./factoryReporters.ts"
import {
  FAILING_GATE_OUTPUT_HEADING,
  persistFailure,
  persistStop,
  runStopRequested,
} from "./factoryStop.ts"
import type { FactoryDeps, FactoryExecutionState } from "./factoryTypes.ts"
import { shortOid } from "./git.ts"
import { commitAll, showIfPresent } from "./gitTree.ts"
import { hostConfigurationStopped } from "./hostConfigurationStop.ts"
import { implementInvocation } from "./permissions.ts"
import { PLAN_ROLLUP_RECORD, PLAN_SCOPE_DOCUMENT, planStatusPath } from "./planPaths.ts"
import { approvedPlanRef, planRecordIntegrityIssues, restorePlanRecord } from "./planRecord.ts"
import { planStatusRecordFromText, recordPlanRun, writeStatusMarker } from "./status.ts"
import { writeCompletionSummary } from "./statusCompletion.ts"
import { ROLLUP_COMPLETE, recordRollupRow } from "./statusRollup.ts"
import { landedCount } from "./taskPool.ts"
import type { FactoryConfig, Plan } from "./types.ts"
import { verificationResult } from "./verificationScope.ts"

/** The plan status the host's completion commit records. */
const COMPLETED_STATUS = "completed"

/** What a stop around the final plan gates keeps: no landing, no task undone. */
const STOPPED_UNLANDED = "the plan is not landed and every task stays landed"

/** Settle a finished worker pool: report a stop or task failure, otherwise integrate and land. */
async function finalizeFactoryRun(
  deps: FactoryDeps,
  state: FactoryExecutionState,
): Promise<string> {
  const taskResult = await taskPoolResult(deps, state)
  if (taskResult !== undefined) {
    return taskResult
  }
  return integrateAndLand(deps, state)
}

/** Resolve stop or failure before integration; no unfinished task may be treated as completed. */
async function taskPoolResult(
  deps: FactoryDeps,
  state: FactoryExecutionState,
): Promise<string | undefined> {
  const { plan, log } = deps
  const { checkpoint, planBranch, runnable, statuses, failed } = state
  if (await runStopRequested(deps)) {
    const cause = await persistStop(deps, checkpoint)
    const landed = landedCount(runnable, (task) => statuses.get(task.id) === "done")
    log(
      `stopped before integration (${landed}/${runnable.length} landed); in-flight role work was interrupted; reason: ${cause}`,
    )
    return stoppedReport(deps.toolCalling, plan.slug, {
      situation: `: ${landed}/${runnable.length} task(s) landed`,
      cause,
      kept: "in-flight role work was interrupted and only landed tasks are kept",
      planBranch,
    })
  }
  const unfinished = runnable.filter((task) => statuses.get(task.id) !== "done")
  if (failed.length === 0 && unfinished.length === 0) {
    return undefined
  }
  if (failed.length === 0) {
    // The checkpoint, dashboard and chat report name the same cause.
    const cause = await persistFailure(
      deps,
      checkpoint,
      `unfinished task(s) ${unfinished.map((task) => task.id).join(", ")} have no runnable dependencies`,
    )
    return `failed: ${cause} — refusing to complete ${plan.slug}`
  }
  const blocked = runnable
    .filter((task) => statuses.get(task.id) !== "done" && !failed.includes(task.id))
    .map((task) => task.id)
  const reasons = failed.flatMap((id) => {
    const reason = checkpoint.tasks[id]?.failureReason
    if (reason) {
      return [`${id}: ${reason}`]
    }
    return []
  })
  // The checkpoint, dashboard and chat report name the same one-line cause; only the
  // chat report adds the rerun advice.
  const cause = await persistFailure(
    deps,
    checkpoint,
    `task(s) ${failed.join(", ")} did not complete${(blocked.length > 0 && `; task(s) ${blocked.join(", ")} were blocked by them`) || ""}${(reasons.length > 0 && `; ${reasons.join("; ")}`) || ""}`,
  )
  return `failed: ${cause} — the plan branch ${planBranch} keeps every landed task; resolve the blocker before rerunning ${implementInvocation(deps.toolCalling, plan.slug)} to retry the failed ones`
}

/**
 * Require the final plan gates and plan-record integrity before recording and
 * landing completion. Completion records and the landing use the plan the
 * gates were run against.
 */
async function integrateAndLand(
  runDeps: FactoryDeps,
  state: FactoryExecutionState,
): Promise<string> {
  const { config, log } = runDeps
  const { checkpoint, planBranch, integrationWorktree } = state
  const stopBeforeGates = await stopBeforeIntegration(runDeps, checkpoint, planBranch)
  if (stopBeforeGates) {
    return stopBeforeGates
  }
  let integration: Awaited<ReturnType<typeof runFinalGates>>
  try {
    integration = await runFinalGates(runDeps, checkpoint, integrationWorktree)
  } catch (error) {
    return await hostConfigurationStopped(runDeps, state, error)
  }
  const stopAfterGates = await stopAfterIntegration(runDeps, checkpoint, planBranch)
  if (stopAfterGates) {
    return stopAfterGates
  }
  if (!integration.ok) {
    const detail = await persistFailure(
      runDeps,
      checkpoint,
      integration.detail,
      integration.evidence,
    )
    return `failed: final plan gates did not pass (${detail}) — the plan branch ${planBranch} is not landed; every task stays landed; resolve the reported blocker before rerunning ${implementInvocation(runDeps.toolCalling, runDeps.plan.slug)} to retry only this stage\n${FAILING_GATE_OUTPUT_HEADING}\n${integration.evidence}`
  }
  const deps = { ...runDeps, plan: integration.plan }
  const { plan } = deps
  const planGateCount = integration.gates.length
  log(`${verificationResult(planGateCount)}; ${endingAction(config)}.`)
  const recordIssue = await planRecordIssue(plan, checkpoint, integrationWorktree)
  if (recordIssue) {
    return `failed: ${await persistFailure(deps, checkpoint, recordIssue)}`
  }
  await assertLandingBase(deps, checkpoint)
  await assertAcceptedPlanHead(deps, state, integration.head, "record completion")
  let completed = integration.head
  if (
    await completionRecorded(plan, checkpoint, { worktree: integrationWorktree, head: completed })
  ) {
    log(
      `completion of ${plan.slug} is already recorded at ${shortOid(completed)}; it is not recorded again.`,
    )
  } else {
    completed = await recordPlanCompletion(deps, state, planGateCount)
  }
  if (config.delivery !== undefined) {
    return deliverCompletedPlan(deps, state, { ...integration, head: completed })
  }
  return landCompletedPlan(deps, state, { ...integration, head: completed })
}

async function stopBeforeIntegration(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
): Promise<string | undefined> {
  const { root, plan } = deps
  if (!(await runStopRequested(deps))) {
    checkpoint.phase = "integrating"
    await using notices = gateMilestones(deps.api, deps.invokingSessionID, deps.signal)
    notices.post(
      `Plan ${plan.slug}: all runnable tasks are landed; starting the final plan gates before landing.`,
      { stage: "integrating" },
    )
    await saveCheckpoint(root, checkpoint)
    deps.log("all runnable tasks landed; starting the final plan gates.")
    return undefined
  }
  return stoppedReport(deps.toolCalling, plan.slug, {
    situation: " before the final plan gates",
    cause: await persistStop(deps, checkpoint),
    kept: STOPPED_UNLANDED,
    planBranch,
  })
}

/** Persist and report a stop seen after the final plan gates. */
async function stopAfterIntegration(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
): Promise<string | undefined> {
  const { plan } = deps
  if (!(await runStopRequested(deps))) {
    return undefined
  }
  const cause = await persistStop(deps, checkpoint)
  return stoppedReport(deps.toolCalling, plan.slug, {
    situation: " after the final plan gates",
    cause,
    kept: STOPPED_UNLANDED,
    planBranch,
  })
}

/** What a run does with its plan once the final plan gates passed, as its log says it. */
function endingAction(config: FactoryConfig): string {
  if (config.delivery !== undefined) {
    return `delivering the plan as a request to the remote ${config.delivery.remote}`
  }
  return `landing the plan on ${config.baseBranch}`
}

/**
 * Whether the completion of `plan` is already recorded at `head`, the plan-branch tip the final
 * plan gates accepted: the plan's own STATUS.md states it completed there and did not at the
 * approved revision. Only the host's completion commit writes that status during a run, so a run
 * stopped between that commit and its landing or delivery (a delivery fault, a crash) lands or
 * delivers the commit it already made when it is run again, and never records completion twice.
 */
async function completionRecorded(
  plan: Plan,
  checkpoint: Checkpoint,
  at: { worktree: string; head: string },
): Promise<boolean> {
  const path = planStatusPath(plan.relPath)
  const completedAt = async (ref: string): Promise<boolean> => {
    const text = await showIfPresent(at.worktree, ref, path)
    if (text === undefined) {
      return false
    }
    const record = planStatusRecordFromText(text)
    return record.kind === "status" && record.status === COMPLETED_STATUS
  }
  return (await completedAt(at.head)) && !(await completedAt(approvedPlanRef(checkpoint)))
}

/** Describe plan-record drift since approval as a bare cause; callers add the failure prefix. */
async function planRecordIssue(
  plan: Plan,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<string | undefined> {
  const issues = await planRecordIntegrityIssues(
    integrationWorktree,
    plan.relPath,
    approvedPlanRef(checkpoint),
    "HEAD",
  )
  if (issues.length === 0) {
    return undefined
  }
  return `the plan record ${plan.relPath} changed during the run — ${issues.join("; ")} — refusing to land ${plan.slug}; the plan branch ${checkpoint.planBranch} is preserved`
}

/**
 * Commit host-owned completion records on the plan branch before the
 * base-branch landing.
 * @returns The completion commit, the exact plan-branch tip landing must merge.
 */
async function recordPlanCompletion(
  deps: FactoryDeps,
  state: FactoryExecutionState,
  planGateCount: number,
): Promise<string> {
  const { plan, log } = deps
  const { integrationWorktree, runnable, skipped } = state
  await restorePlanRecord(integrationWorktree, plan.relPath)
  await recordPlanRun(
    join(integrationWorktree, plan.relPath),
    `completed ${runnable.length}/${runnable.length}${(skipped.length > 0 && `, ${skipped.length} gated skipped`) || ""}; ${verificationResult(planGateCount)}`,
  )
  const statusPath = planStatusPath(join(integrationWorktree, plan.relPath))
  await writeStatusMarker(statusPath, COMPLETED_STATUS)
  await writeCompletionSummary(statusPath, {
    landed: runnable.length,
    skipped: skipped.length,
    planGateCount,
  })
  await writeStatusMarker(
    join(integrationWorktree, plan.relPath, PLAN_SCOPE_DOCUMENT),
    COMPLETED_STATUS,
  )
  await recordRollupRow(
    integrationWorktree,
    plan.slug,
    ROLLUP_COMPLETE,
    `${runnable.length}/${runnable.length}`,
  )
  log(`updated the ${PLAN_ROLLUP_RECORD} roll-up row on the plan branch`)
  // Hook-free, so no repository hook can rewrite the accepted tree after acceptance.
  return commitAll(integrationWorktree, `chore: record completion of ${plan.slug}`)
}

export { finalizeFactoryRun }
