import { join } from "node:path"
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { runIntegrationRounds } from "./factoryIntegration.ts"
import { assertAcceptedPlanHead, assertLandingBase, landCompletedPlan } from "./factoryLanding.ts"
import { followUpEntries, lastIntegrationAction, stoppedReport } from "./factoryReport.ts"
import { persistFailure, persistStop, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, FactoryExecutionState, IntegrationAcceptance } from "./factoryTypes.ts"
import { commitAll } from "./gitTree.ts"
import { implementInvocation } from "./permissions.ts"
import { PLAN_ROLLUP_RECORD, PLAN_SCOPE_DOCUMENT, planStatusPath } from "./planPaths.ts"
import { approvedPlanRef, planRecordIntegrityIssues, restorePlanRecord } from "./planRecord.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { recordPlanRun, writeStatusMarker } from "./status.ts"
import { writeCompletionSummary } from "./statusCompletion.ts"
import { ROLLUP_COMPLETE, recordRollupRow } from "./statusRollup.ts"
import { landedCount } from "./taskPool.ts"
import type { Plan } from "./types.ts"

/** What a stop around integration review keeps: no landing, no task undone. */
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
 * Require integration acceptance and plan-record integrity before recording
 * and landing completion. Completion records and the landing use the plan the
 * acceptance was judged against, including an authorized amendment.
 */
async function integrateAndLand(
  runDeps: FactoryDeps,
  state: FactoryExecutionState,
): Promise<string> {
  const { config, log } = runDeps
  const { checkpoint, planBranch, integrationWorktree } = state
  const stopBeforeReview = await stopBeforeIntegration(runDeps, checkpoint, planBranch)
  if (stopBeforeReview) {
    return stopBeforeReview
  }
  const integration = await runIntegrationRounds(runDeps, checkpoint, integrationWorktree)
  let concurrent: string | undefined
  if (integration.ok) {
    concurrent = ""
  } else {
    ;({ concurrent } = integration)
  }
  const stopAfterReview = await stopAfterIntegration(runDeps, checkpoint, planBranch, concurrent)
  if (stopAfterReview) {
    return stopAfterReview
  }
  if (!integration.ok) {
    const detail = await persistFailure(
      runDeps,
      checkpoint,
      `${integration.detail}${lastIntegrationAction(checkpoint, integration.detail)}`,
    )
    return `failed: integration review did not close (${detail}) — the plan branch ${planBranch} is not landed; every task stays landed; resolve the reported blocker before rerunning ${implementInvocation(runDeps.toolCalling, runDeps.plan.slug)} to retry only this stage`
  }
  const deps = { ...runDeps, plan: integration.plan }
  const { plan } = deps
  log(`integration review accepted; landing the plan on ${config.baseBranch}.`)
  const recordIssue = await planRecordIssue(plan, checkpoint, integrationWorktree)
  if (recordIssue) {
    return `failed: ${await persistFailure(deps, checkpoint, recordIssue)}`
  }
  await assertLandingBase(deps, checkpoint)
  await assertAcceptedPlanHead(deps, state, integration.head, "record completion")
  const completed = await recordPlanCompletion(deps, state, integration)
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
    await saveCheckpoint(root, checkpoint)
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Plan ${plan.slug}: all runnable tasks are landed; starting host-owned integration (approved gates, then independent review).`,
      { stage: "integrating" },
    )
    deps.log("all runnable tasks landed; starting integration gates and review.")
    return undefined
  }
  return stoppedReport(deps.toolCalling, plan.slug, {
    situation: " before integration review",
    cause: await persistStop(deps, checkpoint),
    kept: STOPPED_UNLANDED,
    planBranch,
  })
}

/** Persist and report a stop seen after integration review, naming any `concurrent` review failure. */
async function stopAfterIntegration(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  planBranch: string,
  concurrent?: string,
): Promise<string | undefined> {
  const { plan } = deps
  if (!(await runStopRequested(deps))) {
    return undefined
  }
  const cause = await persistStop(deps, checkpoint, concurrent)
  const attempted = `${checkpoint.integration?.rounds ?? 0} round(s) attempted`
  return stoppedReport(deps.toolCalling, plan.slug, {
    situation: ` after integration review (${attempted}${lastIntegrationAction(checkpoint)})`,
    cause,
    kept: STOPPED_UNLANDED,
    planBranch,
  })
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
  integration: IntegrationAcceptance,
): Promise<string> {
  const { plan, log } = deps
  const { integrationWorktree, runnable, skipped } = state
  const followUps = followUpEntries(integration.followUps)
  await restorePlanRecord(integrationWorktree, plan.relPath)
  await recordPlanRun(
    join(integrationWorktree, plan.relPath),
    `completed ${runnable.length}/${runnable.length}${(skipped.length > 0 && `, ${skipped.length} gated skipped`) || ""}; integration rounds ${integration.rounds}${(followUps.length > 0 && `; follow-ups (${followUps.length} minor integration finding(s)): ${followUps.join("; ")}`) || ""}`,
  )
  const statusPath = planStatusPath(join(integrationWorktree, plan.relPath))
  await writeStatusMarker(statusPath, "completed")
  await writeCompletionSummary(statusPath, {
    landed: runnable.length,
    skipped: skipped.length,
    rounds: integration.rounds,
  })
  await writeStatusMarker(join(integrationWorktree, plan.relPath, PLAN_SCOPE_DOCUMENT), "completed")
  await recordRollupRow(
    integrationWorktree,
    plan.slug,
    ROLLUP_COMPLETE,
    `${runnable.length}/${runnable.length}`,
  )
  log(`updated the ${PLAN_ROLLUP_RECORD} roll-up row on the plan branch`)
  // Hook-free, so no repository hook can rewrite the accepted tree after acceptance.
  return commitAll(integrationWorktree, `chore: record completion of ${plan.slug}`, {
    withoutHooks: true,
  })
}

export { finalizeFactoryRun }
