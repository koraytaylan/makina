/**
 * The task reviewer's verdict turn: the read-only snapshot it judges, the fresh session it gets and
 * the verdict it must return for the scope it was given.
 */
import {
  type CheckoutState,
  checkoutState,
  restoreCheckout,
  sameCheckout,
} from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { CHILD_SESSION_ID_KEY, REVIEW_ID_KEY } from "./externalKeys.ts"
import { branchLabel, resolvedRoleModel } from "./factoryContext.ts"
import { isRecoverableRoleSession, promptVerdictWithFormatRetry } from "./factoryRoleSessions.ts"
import type { FactoryDeps, TaskRunContext } from "./factoryTypes.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { verdictRetryPacket } from "./promptsIntegration.ts"
import { ReviewDeliveryError } from "./reviewDeliveryError.ts"
import { createKeyedSerializer, type KeyedSerializer } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { markCheckoutLeft } from "./taskCheckoutLeft.ts"
import type { ScopeReceipt } from "./taskReviewScopes.ts"
import { taskTurnOptions } from "./taskRunState.ts"
import { reportTaskStage } from "./taskStages.ts"
import { TransientError } from "./transientError.ts"
import type { Verdict } from "./types.ts"
import { parseVerdictRecord } from "./verdict.ts"

const READ_ONLY_REVIEW_CHANGED =
  "Read-only task reviewer changed the checkout; review and prior proofs are invalid"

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

/** The task whose checkout a review pinned, and where its checkpoint is saved. */
interface ReviewedCheckout {
  deps: Pick<FactoryDeps, "root">
  checkpoint: Checkpoint
  tstate: TaskCheckpoint
  worktree: string
}

/** The registry key the process-wide read-only checks live under. */
const READ_ONLY_CHECKS_REGISTRY = "factoryReviewRestores"

/**
 * The read-only checks of each reviewed checkout, one at a time: the reviewers of a round share one
 * checkout, and two that finish together must not restore it at once or read it half restored. The
 * process holds one serializer, so a reloaded module's check waits for one already under way.
 */
function readOnlyChecks(): KeyedSerializer {
  return reloadSafeRegistry(READ_ONLY_CHECKS_REGISTRY, createKeyedSerializer)
}

/** Only requests queued before the read begins can share its observation of the pinned checkout. */
const queuedChecks = new WeakMap<
  CheckoutState,
  { context: ReviewedCheckout; check: Promise<void> }
>()

function assertReadOnlyReview(context: ReviewedCheckout, pinned: CheckoutState): Promise<void> {
  const queued = queuedChecks.get(pinned)
  if (queued?.context === context) {
    return queued.check
  }
  const check = readOnlyChecks().run(context.worktree, () => {
    if (queuedChecks.get(pinned)?.check === check) {
      queuedChecks.delete(pinned)
    }
    return checkReviewedCheckout(context, pinned)
  })
  queuedChecks.set(pinned, { context, check })
  return check
}

/**
 * Require the reviewer checkout to match its pinned state: the same HEAD,
 * branch and content snapshot, so a branch switch at the same commit or any
 * edit, staged or untracked change fails closed. A changed checkout is returned
 * to the pinned snapshot before the review fails, so nothing a reviewer wrote is
 * committed with the task's failure, and the failure says whether that restore
 * succeeded. The round's saved scope verdicts are dropped with it: a reviewer
 * that read the checkout beside the change judged a tree that was never the
 * snapshot, so the next round judges every scope again. A checkout the restore
 * could not return is marked as left on the task's checkpoint state
 * (`TaskCheckpoint.checkoutLeft`) before the review fails, so neither the
 * task's failure nor any later claim of the task commits anything in it.
 */
async function checkReviewedCheckout(
  context: ReviewedCheckout,
  pinned: CheckoutState,
): Promise<void> {
  const { deps, checkpoint, tstate, worktree } = context
  if (sameCheckout(pinned, await checkoutState(worktree))) {
    return
  }
  const restored = await restoreCheckout(worktree, pinned, { allowDetached: false })
  tstate.reviewRound = undefined
  if (restored) {
    await saveCheckpoint(deps.root, checkpoint)
    throw new Error(`${READ_ONLY_REVIEW_CHANGED}; the host restored the reviewed snapshot`)
  }
  await markCheckoutLeft(
    { root: deps.root, checkpoint, tstate },
    {
      head: pinned.head,
      reason: "its reviewer changed it and the host could not restore the reviewed snapshot",
    },
  )
  throw new Error(
    `${READ_ONLY_REVIEW_CHANGED}; the host could not restore the reviewed snapshot, so the task checkout may still hold the reviewer's changes`,
  )
}

/** What a review's stage reports say: its round and the reviewer's model. */
function reviewStageDetail({ deps, tstate }: TaskRunContext) {
  return {
    note: `round ${tstate.reviewAttempts + 1}`,
    model: resolvedRoleModel(deps.config, "reviewer"),
  }
}

/** The format-correction packet a scope's reviewer gets when its reply is not a verdict. */
function scopeRetryPacket(instruction?: string): string {
  if (instruction === undefined) {
    return verdictRetryPacket()
  }
  return `${verdictRetryPacket()}\n\n${instruction}`
}

/**
 * One reviewer's verdict for the scope it judged, with one format correction. The scope's receipt
 * rule decides whether the reply names that scope, and its instruction is repeated with the
 * correction so a reviewer that named another scope is told which name to copy.
 */
function taskReviewVerdict(
  context: TaskRunContext,
  sessionId: string,
  packet: string,
  scope?: { receipt: ScopeReceipt; instruction: string; signal?: AbortSignal },
) {
  const { deps, task } = context
  return promptVerdictWithFormatRetry(deps.api, sessionId, {
    packet,
    retryPacket: scopeRetryPacket(scope?.instruction),
    options: taskTurnOptions(deps, "reviewer", "Reviewer turn", scope?.signal ?? deps.taskSignal),
    // A scoped verdict that does not name its scope is not a verdict for it: the host can then
    // never match the reply to the scope it judged.
    parse: (text) => {
      const record = parseVerdictRecord(text)
      if (!record) {
        return null
      }
      if (scope !== undefined && !scope.receipt.matches(record.raw[REVIEW_ID_KEY])) {
        return null
      }
      return record.verdict
    },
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

export {
  assertReadOnlyReview,
  pinnedReviewCheckout,
  reviewDeliveryFailure,
  reviewStageDetail,
  taskReviewVerdict,
}
