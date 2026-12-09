import { checkoutState } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import type { FactoryDeps, LandingSerializer } from "./factoryTypes.ts"
import { refundToolchainAmendment } from "./planAmendmentEscalation.ts"
import { amendWithRefund } from "./planAmendmentRun.ts"
import { planAuthorizationPath } from "./planPaths.ts"
import { taskPlanAmendmentPacket } from "./promptsAmendment.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { Plan } from "./types.ts"

/**
 * The outcome of a task's plan-amendment escalation: the amended contract, why none applies, or
 * the report of an architect that judged the blocker and left the record as it stands.
 */
type TaskPlanAmendment = { plan: Plan } | { blocked: string } | { unchanged: string }

/**
 * Escalate a task's plan-contract blocker, within the task's `taskAmendments`
 * budget, to a fresh plan-amendment architect in the integration checkout. Each
 * escalation carries the task's whole failure history. The architect judges
 * the blocker against the approved records and either records its own
 * authorization and amends the record, or leaves it untouched. The host judges
 * the amendment exactly as an integration amendment, commits it on the plan
 * branch inside the landing chain and moves the approved plan revision to it.
 */
async function amendPlanForTask(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  taskId: string
  taskWorktree: string
  tstate: TaskCheckpoint
  evidence: string
  serialized: LandingSerializer
}): Promise<TaskPlanAmendment> {
  const { deps, checkpoint, taskId, taskWorktree, tstate, evidence, serialized } = options
  const { taskAmendments } = deps.config
  if ((tstate.amendmentAttempts ?? 0) >= taskAmendments) {
    return {
      blocked: `the task already spent its ${countOf(taskAmendments, "architect-authorized amendment escalation")}`,
    }
  }
  const { integrationWorktree } = checkpoint
  tstate.amendmentAttempts = (tstate.amendmentAttempts ?? 0) + 1
  const escalation = `task ${taskId}: the approved plan contract blocks the task; escalating one plan amendment to the architect (${tstate.amendmentAttempts}/${taskAmendments})`
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(escalation)
  await roleMilestone(deps.api, deps.invokingSessionID, escalation, {
    task: taskId,
    stage: "architect",
    amendment: true,
  })
  const packet = taskPlanAmendmentPacket({
    planRelPath: deps.plan.relPath,
    taskId,
    taskWorktree,
    evidence,
    authorizationPath: planAuthorizationPath(integrationWorktree, deps.plan.relPath),
  })
  const amended = await serialized(async () =>
    amendWithRefund(
      {
        deps,
        checkpoint,
        integrationWorktree,
        before: await checkoutState(integrationWorktree),
      },
      {
        title: `Architect: plan amendment — task ${taskId}`,
        packet,
        commitMessage: `docs(plan): record architect-authorized amendment for task ${taskId}`,
        subject: "blocker",
        card: taskId,
        // The packet sends the architect to the blocked task's preserved implementation.
        readable: [taskWorktree],
      },
      () => {
        tstate.amendmentAttempts = Math.max(0, (tstate.amendmentAttempts ?? 0) - 1)
      },
    ),
  )
  if (amended.rejected) {
    return { blocked: amended.rejected }
  }
  if (amended.plan) {
    deps.log(`task ${taskId}: architect recorded an authorized plan-record amendment`)
    await refundToolchainAmendment(deps, checkpoint, { taskId, tstate, amended: amended.plan })
    return { plan: amended.plan }
  }
  return { unchanged: amended.report }
}
/** Why an escalation ended without an amendment, quoting the architect's bounded report. */
function noAmendmentReason(report: string): string {
  let choice: string
  if (report.trim()) {
    choice = `: ${excerpt(report, MAX_ROLE_SUMMARY_CHARACTERS)}`
  } else {
    choice = ""
  }
  return `the architect made no authorized plan-record change${choice}`
}

export type { TaskPlanAmendment }
export { amendPlanForTask, noAmendmentReason }
