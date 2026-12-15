import { join } from "node:path"
import { checkoutState, restoreCheckout } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import type { FactoryDeps, LandingSerializer } from "./factoryTypes.ts"
import { git, shortOid } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { withDisposableScratchCheckout } from "./gitWorktree.ts"
import { logCheckoutCleanup } from "./lifecycle.ts"
import { loadPlan } from "./plan.ts"
import {
  type PlanAmendmentResult,
  refundInterruptedEscalation,
  refundToolchainAmendment,
} from "./planAmendmentEscalation.ts"
import { amendWithRefund, draftScratchAmendment, settlePlanAmendment } from "./planAmendmentRun.ts"
import { clearReturnedCorrection, recordPlanCorrection } from "./planCorrectionRecord.ts"
import { planAuthorizationPath } from "./planPaths.ts"
import { taskPlanAmendmentPacket } from "./promptsAmendment.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { Plan } from "./types.ts"
import { UnrestoredCheckoutError } from "./unrestoredCheckoutError.ts"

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
function amendmentRequestFor(
  context: { deps: FactoryDeps; taskId: string; taskWorktree: string; evidence: string },
  worktree: string,
) {
  const { deps, taskId, taskWorktree, evidence } = context
  return {
    title: `Architect: plan amendment — task ${taskId}`,
    packet: taskPlanAmendmentPacket({
      planRelPath: deps.plan.relPath,
      taskId,
      taskWorktree,
      evidence,
      authorizationPath: planAuthorizationPath(worktree, deps.plan.relPath),
    }),
    commitMessage: `docs(plan): record architect-authorized amendment for task ${taskId}`,
    subject: "blocker",
    card: taskId,
    // The packet sends the architect to the blocked task's preserved implementation.
    readable: [taskWorktree],
  }
}

type AppliedOutcome =
  | { kind: "settled"; result: PlanAmendmentResult; previousPlan: Plan }
  | { kind: "conflict"; conflictHead: string; currentPlan: Plan }

interface ApplyAmendmentOptions {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  serialized: LandingSerializer
  refund: () => void
  startHead: string
  allowConflictRetry: boolean
}

async function restoreAfterAmendmentFailure(
  options: { deps: FactoryDeps; checkpoint: Checkpoint; integrationWorktree: string },
  currentBefore: Awaited<ReturnType<typeof checkoutState>>,
  reason: string,
): Promise<void> {
  const { deps, checkpoint, integrationWorktree } = options
  const restored = await restoreCheckout(integrationWorktree, currentBefore, {
    allowDetached: false,
  })
  if (!restored) {
    throw new UnrestoredCheckoutError(
      `integration checkout ${integrationWorktree} could not be restored to ${shortOid(currentBefore.head)} after ${reason}`,
    )
  }
  await clearReturnedCorrection(deps.root, checkpoint, currentBefore)
}

async function applyInsideLock(
  options: ApplyAmendmentOptions,
  drafted: { amendedHead: string; report: string },
  fallbackRequest: (worktree: string) => ReturnType<typeof amendmentRequestFor>,
): Promise<AppliedOutcome> {
  const { deps, checkpoint, integrationWorktree, refund, startHead, allowConflictRetry } = options
  const currentBefore = await checkoutState(integrationWorktree)
  let currentPlan = deps.plan
  if (currentBefore.head !== startHead) {
    currentPlan = await loadPlan(join(integrationWorktree, deps.plan.relPath)).catch(
      () => deps.plan,
    )
  }
  const activeDeps: FactoryDeps = { ...deps, plan: currentPlan }
  await recordPlanCorrection(deps.root, checkpoint, { kept: currentBefore.head, amendment: true })
  try {
    const applied = await git(integrationWorktree, [
      "cherry-pick",
      "--no-commit",
      drafted.amendedHead,
    ])
    if (applied.code === 0) {
      const settled = await settlePlanAmendment(
        { deps: activeDeps, checkpoint, integrationWorktree, before: currentBefore },
        fallbackRequest(integrationWorktree).commitMessage,
        drafted.report,
      )
      if (settled.plan === undefined) {
        await restoreAfterAmendmentFailure(options, currentBefore, "plan amendment")
      }
      return { kind: "settled", result: settled, previousPlan: currentPlan }
    }
    await restoreAfterAmendmentFailure(options, currentBefore, "cherry-pick conflict")
    if (allowConflictRetry) {
      return { kind: "conflict", conflictHead: currentBefore.head, currentPlan }
    }
  } catch (error) {
    await refundInterruptedEscalation(
      { deps: activeDeps, checkpoint, integrationWorktree, before: currentBefore },
      error,
      refund,
    )
    throw error
  }
  return {
    kind: "settled",
    previousPlan: currentPlan,
    result: await amendWithRefund(
      { deps: activeDeps, checkpoint, integrationWorktree, before: currentBefore },
      fallbackRequest(integrationWorktree),
      refund,
    ),
  }
}

function applyDraftedAmendment(
  options: ApplyAmendmentOptions,
  drafted: { amendedHead: string; report: string },
  fallbackRequest: (worktree: string) => ReturnType<typeof amendmentRequestFor>,
): Promise<AppliedOutcome> {
  return options.serialized(() => applyInsideLock(options, drafted, fallbackRequest))
}

async function draftInScratch(input: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  head: string
  buildRequest: (worktree: string) => ReturnType<typeof amendmentRequestFor>
  refund: () => void
}) {
  const { deps, checkpoint, head, buildRequest, refund } = input
  return await withDisposableScratchCheckout(
    deps.root,
    {
      ref: head,
      name: "amendment",
      onCleanupFailure: logCheckoutCleanup("plan amendment", deps.log),
    },
    async (scratchDir) =>
      draftScratchAmendment(
        {
          deps,
          checkpoint,
          integrationWorktree: scratchDir,
          before: await checkoutState(scratchDir),
        },
        buildRequest(scratchDir),
        refund,
      ),
  )
}

function draftAndApplyAmendment(input: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  serialized: LandingSerializer
  startHead: string
  buildRequest: (worktree: string) => ReturnType<typeof amendmentRequestFor>
  refund: () => void
}): Promise<{ amended: PlanAmendmentResult; previousPlan: Plan }> {
  let head = input.startHead
  let currentPlan = input.deps.plan
  return repeatSequentially(async (attempt) => {
    const activeDeps: FactoryDeps = { ...input.deps, plan: currentPlan }
    const drafted = await draftInScratch({
      deps: activeDeps,
      checkpoint: input.checkpoint,
      head,
      buildRequest: input.buildRequest,
      refund: input.refund,
    })
    if (drafted.amendedHead === undefined) {
      return { amended: drafted, previousPlan: currentPlan }
    }
    const applied = await applyDraftedAmendment(
      {
        deps: activeDeps,
        checkpoint: input.checkpoint,
        integrationWorktree: input.integrationWorktree,
        serialized: input.serialized,
        refund: input.refund,
        startHead: head,
        allowConflictRetry: attempt === 0,
      },
      { amendedHead: drafted.amendedHead, report: drafted.report },
      input.buildRequest,
    )
    if (applied.kind === "settled") {
      const { result, previousPlan } = applied
      return { amended: result, previousPlan }
    }
    head = applied.conflictHead
    ;({ currentPlan } = applied)
    return REPEAT
  })
}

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
  const refund = (): void => {
    tstate.amendmentAttempts = Math.max(0, (tstate.amendmentAttempts ?? 0) - 1)
  }
  const buildRequest = (worktree: string) =>
    amendmentRequestFor({ deps, taskId, taskWorktree, evidence }, worktree)
  const startHead = await serialized(() => revParse(integrationWorktree, "HEAD"))
  const { amended, previousPlan } = await draftAndApplyAmendment({
    deps,
    checkpoint,
    integrationWorktree,
    serialized,
    startHead,
    buildRequest,
    refund,
  })
  if (amended.rejected) {
    return { blocked: amended.rejected }
  }
  if (amended.plan) {
    deps.log(`task ${taskId}: architect recorded an authorized plan-record amendment`)
    await refundToolchainAmendment(deps, checkpoint, {
      taskId,
      tstate,
      previous: previousPlan,
      amended: amended.plan,
    })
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
