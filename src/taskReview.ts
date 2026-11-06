/** Task review stage: the host review snapshot, a fresh read-only reviewer and its verdict routing. */
import { type CheckoutState, checkoutState, sameCheckout } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import { errorMessage } from "./errorMessage.ts"
import { CHILD_SESSION_ID_KEY, PARENT_ID_KEY } from "./externalKeys.ts"
import { branchLabel, resolvedRoleModel, writeTaskStatus } from "./factoryContext.ts"
import {
  finishAfterTurn,
  isRecoverableRoleSession,
  promptVerdictWithFormatRetry,
  settled,
  spawnTrackedSession,
} from "./factoryRoleSessions.ts"
import { reviewerRules } from "./factoryRoles.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { taskChecks } from "./planChecks.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { reviewBriefPacket, verdictRetryPacket } from "./promptsIntegration.ts"
import { ReviewDeliveryError } from "./reviewDeliveryError.ts"
import { taskReviewDiff } from "./reviewDiff.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { TaskProgress } from "./taskOrchestratorTypes.ts"
import { escalateTaskBlocker, retryTaskImplementation } from "./taskRetry.ts"
import {
  assertOwnedTaskBranch,
  focusedPacket,
  rethrowIfStopping,
  type TaskDriveState,
  taskProgress,
  taskStage,
  taskTurnOptions,
} from "./taskRunState.ts"
import { reportTaskStage } from "./taskStages.ts"
import { implementationRole, implementationWork } from "./taskWorker.ts"
import { TransientError } from "./transientError.ts"
import { DEFAULT_FINDING_SEVERITY, type Verdict } from "./types.ts"
import { parseVerdict } from "./verdict.ts"

async function advanceTaskReview(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  let review: TaskReview
  try {
    review = await requestTaskReview(state.context, instructions)
  } catch (error) {
    await rethrowIfStopping(state.context.deps, error)
    if (!(error instanceof ReviewDeliveryError)) {
      throw error
    }
    return escalateTaskBlocker(
      state,
      "review",
      `Independent review session failed: ${errorMessage(error)}`,
    )
  }
  const { verdict, reviewedHead } = review
  if (!verdict) {
    return escalateTaskBlocker(
      state,
      "review",
      "Independent review returned no valid verdict after format correction",
    )
  }
  if (verdict.verdict === "ACCEPT") {
    state.accepted = true
    // The review's read-only guard already proved HEAD is this snapshot with a clean tree.
    state.acceptedHead = reviewedHead
    state.stage = "land"
    return taskProgress(state, JSON.stringify(verdict))
  }
  const { context } = state
  context.tstate.reviewAttempts += 1
  context.tstate.rejectedWork = await implementationWork(context)
  const evidence = rejectionChecklist(verdict)
  if (implementationRole(context) === "architect" && context.developerSessionId) {
    // The live architect holds the context, and a report-only diagnosis would forbid it to edit.
    state.reviewCorrection = evidence
  }
  return retryTaskImplementation(state, "review", evidence)
}

/** One independent task review: its verdict, if valid, and the snapshot it judged. */
interface TaskReview {
  verdict: Verdict | null
  /** Commit the reviewer judged; HEAD still equals it with a clean tree after cleanup. */
  reviewedHead: string
}

/**
 * Commit the task's review snapshot after restoring the approved plan record.
 * Each configured reviewer gets a fresh read-only session, one verdict-format retry, and cleanup.
 */
async function requestTaskReview(context: TaskRunContext, instructions = ""): Promise<TaskReview> {
  const { deps, task, worktree, checkpoint, tstate } = context
  const { config, invokingSessionID, log, plan, root } = deps
  // The host commits the review snapshot on HEAD, so HEAD must be the owned branch.
  await assertOwnedTaskBranch(context, "submit the task for review")
  await restorePlanRecord(worktree, plan.relPath)
  await writeTaskStatus(worktree, plan, task, { status: "in_review" })
  if (!(await statusClean(worktree))) {
    // Hook-free, so the snapshot the reviewer judges is exactly the tree the gates proved.
    await commitAll(worktree, `chore: submit task ${task.id} for review`, { withoutHooks: true })
  }
  tstate.stage = "review"
  await saveCheckpoint(root, checkpoint)
  const stage = reviewStageDetail(context)
  await taskStage(deps, "review", stage)
  const review = await taskReviewDiff(worktree, {
    planBranch: checkpoint.planBranch,
    planPath: plan.relPath,
  })
  const { diff, head: reviewedHead } = review
  const pinned = await pinnedReviewCheckout(context, reviewedHead)
  const { model } = stage
  log(
    `task ${task.id}: review ${stage.note} — a fresh read-only subagent on ${model} judges the diff`,
  )
  const packet = `${taskReviewPacket(context, diff, instructions)}\n\n# Host review provenance\nSnapshot: ${reviewedHead}\nAll best common ancestors: ${review.bases.join(", ")}\nComparison base: ${review.base}\nOnly this plan's independently protected records and tool lockfiles are omitted; all implementation changes, including paths outside touches, remain in the diff.`
  const reviewerSessionId = await spawnTrackedSession(deps, {
    [PARENT_ID_KEY]: invokingSessionID,
    title: `Reviewer: ${task.file}`,
    directory: worktree,
    permissions: reviewerRules(plan),
    verification: taskChecks(task, config),
    model,
  })
  // A failed save is the turn's terminal error, so the spawned reviewer is still finished.
  const turn = await settled(
    (async () => {
      tstate.reviewerSessionID = reviewerSessionId
      await saveCheckpoint(root, checkpoint)
      await assertReadOnlyReview(worktree, pinned)
      return taskReviewVerdict(context, reviewerSessionId, packet)
    })(),
  )
  try {
    // An unconfirmed finish stays terminal and still names the review turn's own failure.
    await finishAfterTurn(deps, invokingSessionID, reviewerSessionId, turn)
  } finally {
    // A read-only violation overrides every turn and cleanup outcome.
    await assertReadOnlyReview(worktree, pinned)
  }
  if (!("error" in turn)) {
    return { verdict: turn.value, reviewedHead }
  }
  reviewDeliveryFailure(turn.error)
}

/**
 * Rethrows a failed review turn unless it is a transient delivery failure, which becomes a
 * retryable ReviewDeliveryError. Cleanup and snapshot errors must remain terminal, never be
 * mistaken for a recoverable model reply.
 */
function reviewDeliveryFailure(deliveryError: unknown): never {
  if (!(deliveryError instanceof TransientError)) {
    throw deliveryError
  }
  // A vanished reviewer session is recoverable in a fresh independent session.
  if (isRecoverableRoleSession(deliveryError)) {
    throw deliveryError
  }
  throw new ReviewDeliveryError(deliveryError.message, { cause: deliveryError })
}

const READ_ONLY_REVIEW_CHANGED =
  "Read-only task reviewer changed the checkout; review and prior proofs are invalid"

/**
 * Capture the reviewed checkout before any reviewer session exists; it must be
 * clean on the owned task branch at the reviewed snapshot commit, or the
 * review cannot start. A branch mismatch is refused on its own, naming the
 * actual branch, because no reviewer has run yet to blame.
 */
async function pinnedReviewCheckout(
  context: TaskRunContext,
  reviewedHead: string,
): Promise<CheckoutState> {
  const { worktree, taskBranch, task } = context
  const pinned = await checkoutState(worktree)
  if (pinned.branch !== taskBranch) {
    throw new Error(
      `refused: task ${task.id} checkout ${worktree} is on ${branchLabel(pinned.branch)}, not its owned branch ${taskBranch}; refusing to review work outside the task branch`,
    )
  }
  if (pinned.head !== reviewedHead || !pinned.clean) {
    throw new Error(READ_ONLY_REVIEW_CHANGED)
  }
  return pinned
}

/**
 * Require the reviewer checkout to match its pinned state: the same HEAD,
 * branch and content snapshot, so a branch switch at the same commit or any
 * edit, staged or untracked change fails closed.
 */
async function assertReadOnlyReview(worktree: string, pinned: CheckoutState): Promise<void> {
  if (!sameCheckout(pinned, await checkoutState(worktree))) {
    throw new Error(READ_ONLY_REVIEW_CHANGED)
  }
}

/** What a review's stage reports say: its round and the reviewer's model. */
function reviewStageDetail({ deps, tstate }: TaskRunContext) {
  return {
    note: `round ${tstate.reviewAttempts + 1}`,
    model: resolvedRoleModel(deps.config, "reviewer"),
  }
}

function taskReviewVerdict(
  context: TaskRunContext,
  sessionId: string,
  packet: string,
): Promise<Verdict | null> {
  const { deps, task } = context
  return promptVerdictWithFormatRetry(deps.api, sessionId, {
    packet,
    retryPacket: verdictRetryPacket(),
    options: taskTurnOptions(deps),
    parse: parseVerdict,
    announce: (verdict) => announceTaskVerdict(context, sessionId, verdict),
    onFormatRetry: () => {
      const stage = reviewStageDetail(context)
      reportTaskStage(deps, task.id, "review", { ...stage, note: `${stage.note} · fmt` })
    },
  })
}

/** Report a parsed task verdict in the main chat, whether the first reply or its retry produced it. */
async function announceTaskVerdict(
  context: TaskRunContext,
  sessionId: string,
  verdict: Verdict,
): Promise<Verdict> {
  const { deps, task } = context
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Task ${task.id}: ${verdict.verdict} (${verdict.findings.length} findings).`,
    {
      [CHILD_SESSION_ID_KEY]: sessionId,
      task: task.id,
      role: "reviewer",
      verdict: verdict.verdict,
    },
  )
  return verdict
}

function taskReviewPacket(context: TaskRunContext, diff: string, instructions: string): string {
  const packet = reviewBriefPacket({
    plan: context.deps.plan,
    task: context.task,
    diff,
    instructions: context.instructions,
    root: context.worktree,
    toolCalling: context.deps.toolCalling,
  })
  const evidence =
    context.gatesOutput ||
    "No host task gate evidence is available; request approved lightweight checks and reject any unproved executable Done when."
  const drift = (context.contractDrift && `\n\n${context.contractDrift}`) ?? ""
  return focusedPacket(
    context.deps,
    `${packet}${drift}\n\n# Host task gate evidence\n${evidence}`,
    instructions,
  )
}

function rejectionChecklist(verdict: Verdict): string {
  const { findings } = verdict
  return [
    "Files to commit (fix these findings):",
    ...findings.map((finding) => {
      let choice6: string
      if (finding.fix) {
        choice6 = ` — ${finding.fix}`
      } else {
        choice6 = ""
      }
      return `- ${finding.file ?? "(file n/a)"}: ${finding.title}${choice6}`
    }),
    "Files to undo (collateral edits, if any): none known",
    "",
    "Reviewer notes:",
    ...findings.map((finding) => {
      let choice7: string
      if (finding.note) {
        choice7 = `\n  ${finding.note}`
      } else {
        choice7 = ""
      }
      return `- [${finding.severity ?? DEFAULT_FINDING_SEVERITY}] ${finding.title}${choice7}`
    }),
  ].join("\n")
}

export { advanceTaskReview }
