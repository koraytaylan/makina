/** Authoring a planning branch: the authored plans, their integration review, and the ready result and approval sentence. */
import { APPROVE_COMMAND_NAME, SUMMARY_COMMAND_NAME } from "./commandText.ts"
import { countOf } from "./countText.ts"
import { revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { ignoreRejection } from "./noop.ts"
import { createPlanningBranch } from "./planningBranch.ts"
import { integration, parallel } from "./planningIntegration.ts"
import type { PlanningClose } from "./planningOperation.ts"
import { authorPlan } from "./planningPass.ts"
import { savePlanningRecord } from "./planningRecords.ts"
import { closeForError, forgetRun, type PlanningState, planningRegistry } from "./planningState.ts"
import type { PlanningRecord, PlanningRun } from "./planningTypes.ts"
import { validatePlanningRecord } from "./planningValidation.ts"
import { roleMilestone } from "./sessionActivity.ts"

/** The approval the ready result's next step names: the dashboard, then `/makina-approve` with the branch. */
function approvalNext(branch: string): string {
  return `/${SUMMARY_COMMAND_NAME}; /${APPROVE_COMMAND_NAME} ${branch}`
}

/** The approval sentence of the ready milestone, naming the same command as `approvalNext`. */
function approvalSentence(branch: string): string {
  return `Approve with /${APPROVE_COMMAND_NAME} ${branch}`
}

/** The summary of a reviewed, ready planning branch: its reviewed head, its plans and its approval step. */
function readyBranchSummary(record: PlanningRecord, reviewedHead: string): string {
  return `Planning branch ${record.branch} is ready at ${reviewedHead} with ${record.plans.length} plan(s); reviewed with no medium-or-higher findings. ${approvalSentence(record.branch)}. Plans: ${record.plans.map((plan) => `${plan.slug} (depends on ${JSON.stringify(plan.dependsOn)})`).join("; ")}.`
}

/** Announce a reviewed, ready planning branch: the result names its approval step, and the milestone keeps it visible if the tool result is dropped. */
async function announceReadyBranch(
  state: PlanningState,
  request: { sessionId: string; run: PlanningRun; reviewedHead: string },
): Promise<unknown> {
  const { sessionId, run, reviewedHead } = request
  const result = {
    branch: run.record.branch,
    directory: run.record.directory,
    plans: run.record.plans,
    reviewedCommit: run.record.readyOid,
    review: "ACCEPT; no medium-or-higher findings",
    next: approvalNext(run.record.branch),
    implemented: false,
  }
  // Keep the reviewed branch visible even when an outer tool wrapper drops
  // the returned value; the host, not the model's tool call, owns the outcome.
  await roleMilestone(state.api, sessionId, readyBranchSummary(run.record, reviewedHead), {
    action: "planning-author",
  })
  return result
}

async function author(
  state: PlanningState,
  request: { sessionId: string; run: PlanningRun; slug: string; plans: unknown },
): Promise<unknown> {
  const { sessionId, run, slug, plans } = request
  const { root } = run.record
  const { activeRepositories } = planningRegistry()
  if (activeRepositories.has(run.repositoryKey)) {
    throw new Error("another planning workflow is active in this repository")
  }
  // Unreachable today (branch-bearing runs are released below); asserts no overwrite.
  if (run.record.branch) {
    throw new Error(
      `planning already attempted on ${run.record.branch}; retained work must not be overwritten`,
    )
  }
  activeRepositories.add(run.repositoryKey)
  let close: PlanningClose | undefined
  try {
    // Creating the planning branch checks the base tree and adds its checkout: a visible step first.
    await roleMilestone(
      state.api,
      sessionId,
      `Creating the planning branch from ${run.config.baseBranch}: validating the base tree and adding its checkout.`,
    )
    run.record = await createPlanningBranch(root, slug, run.config.baseBranch, plans)
    run.card?.batch(run.record)
    await roleMilestone(
      state.api,
      sessionId,
      `Planning on ${run.record.branch}: ${countOf(run.record.plans.length, "plan")}; total worker concurrency ${run.config.concurrency}.`,
    )
    await parallel(
      run,
      run.record.plans.map(
        (plan) => () => authorPlan(state, { parent: sessionId, run, plan, feedback: "" }),
      ),
    )
    const reviewedHead = await integration(state, { parent: sessionId, run })
    await validatePlanningRecord(run.record)
    if (!(await statusClean(run.record.directory))) {
      throw new Error("planning checkout contains uncommitted changes")
    }
    if ((await revParse(run.record.directory, "HEAD")) !== reviewedHead) {
      throw new Error("planning branch changed after integration review")
    }
    run.record.readyOid = reviewedHead
    await savePlanningRecord(run.record)
    return await announceReadyBranch(state, { sessionId, run, reviewedHead })
  } catch (error) {
    if (run.record.branch) {
      close = closeForError(state, error, run.record)
    }
    throw error
  } finally {
    activeRepositories.delete(run.repositoryKey)
    if (run.record.branch) {
      ignoreRejection(forgetRun(state, sessionId, close))
      state.requests.delete(sessionId)
      planningRegistry().owners.delete(sessionId)
    }
  }
}

export { author, readyBranchSummary }
