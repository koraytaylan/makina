/**
 * A feedback round: the run of a delivered plan whose request a trusted reviewer asked to change.
 * Under the run lock it looks at the request again, answers the feedback with the host's reviewed
 * correction, judges the answer with the final plan gates and pushes it to the request, so the plan
 * rests in review again. It never lands the plan locally, and the plan branch never keeps work that
 * independent review did not accept.
 */
import { join } from "node:path"
import { integrationWorktreePath, planBranchName, saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { countOf } from "./countText.ts"
import { type DeliveryReport, settleLookedRequest, withRequestLook } from "./deliverySettle.ts"
import {
  type ReviewCheckpoint,
  requestName,
  staysInReview,
  stoppedSettlement,
} from "./deliverySettlement.ts"
import { errorMessage, refusalOf } from "./errorMessage.ts"
import { publishProgress } from "./factoryActivity.ts"
import { stoppedReport } from "./factoryReport.ts"
import { concurrentFailure, runStopRequested, stopCause } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { registerIntegrationWorktree } from "./factoryWorktree.ts"
import { answerFeedback, stopUnanswered } from "./feedbackAnswer.ts"
import { deliverAnswer, gateAndDeliver, postComment } from "./feedbackPush.ts"
import { checkBeforeGates, checkFeedbackBranch } from "./feedbackRequest.ts"
import {
  discardStoppedRound,
  type RoundResume,
  resumeInterruptedRound,
} from "./feedbackRoundState.ts"
import { budgetSpentComment, type RoundCount, roundName } from "./feedbackText.ts"
import type { ReviewFeedback } from "./forge.ts"
import { loadPlan } from "./plan.ts"
import { correctionStart } from "./reviewedCorrection.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { tokenRecorder } from "./tokenUsage.ts"

/** The round a run in review would spend next, of the request's budget. */
function nextRound(deps: FactoryDeps, checkpoint: ReviewCheckpoint): RoundCount {
  return { round: checkpoint.delivery.rounds + 1, budget: deps.config.reviewRounds }
}

/** The round's dependencies: the plan as the plan checkout holds it, its tokens and its stage note. */
async function roundDependencies(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
): Promise<FactoryDeps> {
  const plan = await loadPlan(join(checkpoint.integrationWorktree, deps.plan.relPath))
  plan.relPath = deps.plan.relPath
  const count = nextRound(deps, checkpoint)
  return {
    ...deps,
    plan,
    stageNote: `feedback round ${count.round}/${count.budget}`,
    recordTokens: tokenRecorder(checkpoint, {
      total: "integrationTokens",
      stages: "integrationTokenStages",
    }),
  }
}

/** Save the run in an active phase, so a crash is found and settled by the abandoned-run rule. */
async function saveActive(deps: FactoryDeps, checkpoint: ReviewCheckpoint): Promise<void> {
  checkpoint.delivery.feedbackStopped = undefined
  checkpoint.phase = "integrating"
  checkpoint.stopReason = undefined
  checkpoint.failureReason = undefined
  checkpoint.failureEvidence = undefined
  checkpoint.finalGateFingerprint = undefined
  await saveCheckpoint(deps.root, checkpoint)
}

/** Stop a request whose rounds are spent, saying so on the request once; nothing else changes. */
async function stopSpentBudget(deps: FactoryDeps, checkpoint: ReviewCheckpoint): Promise<string> {
  const budget = deps.config.reviewRounds
  const count = { round: budget, budget }
  let cause = `the ${requestName(checkpoint.delivery)} has spent its ${countOf(budget, "feedback round")} (review_rounds under [caps] in factory.toml); answer the feedback by hand, or raise review_rounds and resume the plan`
  if (checkpoint.delivery.notifiedReviewLimit !== budget) {
    try {
      await postComment(
        { deps, checkpoint, count, notes: [], report: "" },
        budgetSpentComment(deps.plan.slug, budget),
        { spentLimit: budget },
      )
    } catch (error) {
      cause += `; the comment saying so was not posted: ${errorMessage(error)}`
    }
  }
  checkpoint.delivery.feedbackStopped = true
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(deps.root, checkpoint)
  return stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: " before a feedback round",
    cause,
    kept: "the plan branch, its checkout and the delivery record are kept and nothing was pushed",
    planBranch: checkpoint.planBranch,
  })
}

/**
 * Answer the changes a trusted reviewer asked for: record the round as started (the run leaves
 * review for an active phase), answer it, then gate and deliver an accepted answer.
 */
async function answerChanges(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  feedback: ReviewFeedback,
): Promise<string> {
  const { delivery } = checkpoint
  const before = await correctionStart(checkpoint.integrationWorktree, checkpoint.planBranch)
  if ("refused" in before || before.head !== delivery.head) {
    return refusalOf(
      `the plan checkout ${checkpoint.integrationWorktree} is not clean at the delivered head of the ${requestName(delivery)}, so no feedback round can start; ${staysInReview(deps.plan.slug)}`,
    )
  }
  const count = nextRound(deps, checkpoint)
  delivery.round = { kept: delivery.head }
  if (feedback.answered !== undefined) {
    delivery.round.answered = feedback.answered
  }
  if (feedback.cursor !== undefined) {
    delivery.round.cursor = feedback.cursor
    delivery.round.boundary = feedback.boundary
  }
  await saveActive(deps, checkpoint)
  await announceRound(deps, checkpoint, count, feedback)
  const scope = { deps, checkpoint, count, notes: feedback.notes, before }
  const outcome = await answerFeedback(scope)
  if (!outcome.corrected) {
    return stopUnanswered(scope, outcome.reason)
  }
  delivery.round = { ...delivery.round, kept: outcome.head }
  await saveCheckpoint(deps.root, checkpoint)
  return gateAndDeliver({ ...scope, report: outcome.report }, outcome.head)
}

/** Show the round in the conversation and on both run views before its architect starts. */
async function announceRound(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  count: RoundCount,
  feedback: ReviewFeedback,
): Promise<void> {
  await publishProgress(deps, {
    stage: "fix",
    label: `answering review feedback: ${roundName(count)}`,
    completed: 0,
    total: 0,
    startedAt: Date.now(),
  })
  let remaining = ""
  if (feedback.outstanding !== undefined) {
    remaining = ` A later look will check ${countOf(feedback.outstanding, "more note")}.`
  }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Plan ${deps.plan.slug}: ${roundName(count)} answers ${countOf(feedback.notes.length, "note")} of review feedback on the ${requestName(checkpoint.delivery)}.${remaining}`,
    { stage: "review" },
  )
}

/** What a look taken under the lock came to: a report, or the changes a round answers. */
type LookTaken = DeliveryReport | { feedback: ReviewFeedback }

/**
 * Look at the request under the lock and settle there any answer but changes, which a round
 * answers: a fault of the settlement is then reported as a fault of the look is, with the run left
 * in review and the remote named, never its URL.
 */
function lookUnderLock(deps: FactoryDeps, checkpoint: ReviewCheckpoint): Promise<LookTaken> {
  return withRequestLook<LookTaken>(deps, checkpoint, {
    act: async (service, look) => {
      const settlement = { deps, checkpoint, service, request: look.request }
      if (look.kind === "changes") {
        await checkFeedbackBranch(settlement)
        return { feedback: look.feedback }
      }
      return { report: await settleLookedRequest(settlement, look, checkpoint) }
    },
  })
}

/** Carry on from where the run found the round: look at the request again, gate or deliver. */
async function continueRound(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  resume: RoundResume,
): Promise<string> {
  if (resume.kind === "look") {
    // The feedback may have changed while admission ran: only the look under the lock decides.
    const looked = await lookUnderLock(deps, checkpoint)
    if ("report" in looked) {
      return looked.report
    }
    if (checkpoint.delivery.rounds >= deps.config.reviewRounds) {
      return stopSpentBudget(deps, checkpoint)
    }
    return answerChanges(await roundDependencies(deps, checkpoint), checkpoint, looked.feedback)
  }
  if (resume.kind === "gate") {
    const refused = await checkBeforeGates(deps, checkpoint)
    if (refused !== undefined) {
      return refused.report
    }
  }
  const roundDeps = await roundDependencies(deps, checkpoint)
  const answer = { deps: roundDeps, checkpoint, count: nextRound(deps, checkpoint) }
  await saveActive(roundDeps, checkpoint)
  if (resume.kind === "deliver") {
    return deliverAnswer({ ...answer, notes: [], report: "" }, resume.head)
  }
  return gateAndDeliver({ ...answer, notes: [], report: "" }, resume.head)
}

/**
 * Settle a stop of the round: a round that had not passed its gates is discarded, uncounted, and the
 * run rests in review so the next look finds the same feedback; a round whose push may be under way
 * keeps its gated answer and stops, so a resume pushes it.
 */
async function settleStoppedRound(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
): Promise<string> {
  const { delivery } = checkpoint
  const cause = stopCause(deps)
  const name = roundName(nextRound(deps, checkpoint))
  if (delivery.round === undefined) {
    return stoppedSettlement(deps, delivery)
  }
  if (delivery.round.gated !== true) {
    await discardStoppedRound(deps, checkpoint)
    return `stopped safely during ${name} of plan ${deps.plan.slug}: ${cause}; the round's changes were discarded and nothing was pushed, so ${staysInReview(deps.plan.slug)} and the next look at the ${requestName(delivery)} finds the same feedback`
  }
  checkpoint.delivery.feedbackStopped = true
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(deps.root, checkpoint)
  return stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: ` while delivering ${name}`,
    cause,
    kept: "the independently reviewed answer stays on the plan branch; resuming the plan pushes it",
    planBranch: checkpoint.planBranch,
  })
}

/**
 * Settle a round that threw. A stop is classified first. Any other error before the round started
 * leaves the run in review and is reported as a refusal; after it started, the run stops with the
 * cause and keeps the round's record, from which a resume carries on safely. Never a failure: an
 * automatic repair cannot answer a reviewer.
 */
async function settleRoundError(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  error: unknown,
): Promise<string> {
  if ((await runStopRequested(deps)) || concurrentFailure(error, deps.signal) === "") {
    return settleStoppedRound(deps, checkpoint)
  }
  const cause = `${roundName(nextRound(deps, checkpoint))} could not complete: ${errorMessage(error)}`
  deps.log(cause)
  if (checkpoint.delivery.round === undefined && checkpoint.phase === "review") {
    return refusalOf(`${cause}; ${staysInReview(deps.plan.slug)}`)
  }
  checkpoint.delivery.feedbackStopped = true
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(deps.root, checkpoint)
  return stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: "",
    cause,
    kept: "nothing was pushed that independent review and the final plan gates did not pass, and the round's record is kept; resuming the plan returns its branch to what the round kept and carries on",
    planBranch: checkpoint.planBranch,
  })
}

/**
 * Run a feedback round on `saved`, the checkpoint read under the run lock, which is in review or
 * holds the record of an interrupted round. The plan checkout is attached, an interrupted round is
 * settled from its record, and the request is looked at again; only changes still requested start a
 * round. Every outcome is a report: a stop rests the run in review or stops it, an error stops it
 * with its cause, and nothing here fails the run.
 */
async function runFeedbackRound(deps: FactoryDeps, saved: Checkpoint): Promise<string> {
  const { delivery } = saved
  const { slug } = deps.plan
  if (
    delivery === undefined ||
    saved.planBranch !== planBranchName(slug) ||
    saved.integrationWorktree !== integrationWorktreePath(deps.root, slug)
  ) {
    return refusalOf("checkpoint does not match this plan and factory configuration")
  }
  const checkpoint: ReviewCheckpoint = { ...saved, delivery }
  checkpoint.invokingSessionID = deps.invokingSessionID
  try {
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Makina feedback round: attaching the plan checkout of ${slug} on ${checkpoint.planBranch}.`,
      { stage: "setup" },
    )
    await registerIntegrationWorktree(
      deps,
      checkpoint.planBranch,
      checkpoint.integrationWorktree,
      checkpoint.base,
    )
    const resume = await resumeInterruptedRound(deps, checkpoint)
    return await continueRound(deps, checkpoint, resume)
  } catch (error) {
    return settleRoundError(deps, checkpoint, error)
  }
}

export { runFeedbackRound }
