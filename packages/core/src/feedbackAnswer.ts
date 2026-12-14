/**
 * The answer of one feedback round: the host's reviewed correction with the review feedback in its
 * packets, tried within a small budget, and the stop of a round that produced no accepted answer.
 */

import type { CheckoutState } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import { type ReviewCheckpoint, requestName } from "./deliverySettlement.ts"
import { errorMessage } from "./errorMessage.ts"
import { stoppedReport } from "./factoryReport.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { postComment } from "./feedbackPush.ts"
import { ANSWER_SUBJECT_LEAD } from "./feedbackRoundState.ts"
import { type RoundCount, roundName, unansweredComment } from "./feedbackText.ts"
import type { ReviewNote } from "./forge.ts"
import {
  type FeedbackPacketInput,
  feedbackReviewPacket,
  feedbackRoundPacket,
} from "./promptsFeedback.ts"
import { type CorrectionOutcome, type CorrectionUse, correctOnce } from "./reviewedCorrection.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"

/**
 * Answers one round tries before it gives up. Not `caps.gate_corrections`: that budget belongs to
 * the final plan gates, which run right after an accepted answer and correct their own failures
 * from it. Two attempts let the reason a first answer was discarded reach a second architect, and
 * no more: a round that cannot answer is stopped for a person rather than retried at cost.
 */
const MAX_ANSWER_ATTEMPTS = 2

/** What the round's architect and reviewer answer: the request, its notes and the plan checkout. */
interface AnswerScope {
  readonly deps: FactoryDeps
  readonly checkpoint: ReviewCheckpoint
  readonly count: RoundCount
  readonly notes: readonly ReviewNote[]
  /** The clean plan checkout at the delivered head, which a discarded answer returns to. */
  readonly before: CheckoutState
}

/** The words and packets of one attempt to answer the feedback. */
function feedbackUse(scope: AnswerScope, attempt: number): CorrectionUse {
  const { deps, checkpoint, count, notes } = scope
  const request = requestName(checkpoint.delivery)
  const name = roundName(count)
  const input: FeedbackPacketInput = {
    plan: deps.plan,
    root: checkpoint.integrationWorktree,
    toolCalling: deps.toolCalling,
    request,
    notes,
  }
  return {
    title: `${name[0]?.toUpperCase() ?? ""}${name.slice(1)}`,
    logPrefix: name,
    subject: "feedback round",
    attempt: `answer ${attempt}/${MAX_ANSWER_ATTEMPTS}`,
    logAction: "answers the review feedback",
    notice: `an architect answers the review feedback on the ${request}`,
    reviewNote: "answer",
    startTree: "the delivered tree",
    restartWith: "the same feedback",
    commitMessage: `${ANSWER_SUBJECT_LEAD}${name}`,
    architectPacket: (rejection) => feedbackRoundPacket(input, rejection),
    reviewPacket: (diff) => feedbackReviewPacket(input, diff),
  }
}

/**
 * Answer the feedback with at most {@link MAX_ANSWER_ATTEMPTS} reviewed corrections; a discarded
 * attempt's reason reaches the next architect.
 * @returns The accepted answer, or the last attempt's reason for discarding it.
 * @throws {Error} A stop, after the plan checkout is back at the delivered head.
 */
function answerFeedback(scope: AnswerScope): Promise<CorrectionOutcome> {
  const { deps, checkpoint, before, count } = scope
  let rejection: string | undefined
  return repeatSequentially(async (index) => {
    const attempt = index + 1
    const outcome = await correctOnce(
      {
        deps,
        integrationWorktree: checkpoint.integrationWorktree,
        before,
        use: feedbackUse(scope, attempt),
      },
      rejection,
    )
    if (outcome.corrected || attempt >= MAX_ANSWER_ATTEMPTS) {
      return outcome
    }
    deps.log(
      `${roundName(count)}: answer ${attempt}/${MAX_ANSWER_ATTEMPTS} was discarded: ${outcome.reason}`,
    )
    rejection = outcome.reason
    return REPEAT
  })
}

/**
 * Stop a round that produced no accepted answer. The plan checkout is already back at the delivered
 * head and nothing was pushed; the round is counted, so the budget bounds such rounds, and the
 * cursor does not move, so the feedback is not dropped. One comment says why; one that cannot be
 * posted is logged and named in the report. The run is stopped, not in review, so nothing looks at
 * the request again until a person resumes the plan, which rests it in review once more.
 */
async function stopUnanswered(scope: AnswerScope, reason: string): Promise<string> {
  const { deps, checkpoint, count } = scope
  const { delivery } = checkpoint
  const cause = `${roundName(count)} produced no accepted answer to the review feedback: ${reason}`
  let note = ""
  try {
    await postComment(
      { deps, checkpoint, count, notes: scope.notes, report: "" },
      unansweredComment(deps.root, deps.plan.slug, { ...count, reason }),
    )
  } catch (error) {
    deps.log(`${roundName(count)}: ${errorMessage(error)}`)
    note = `; the comment saying so was not posted: ${errorMessage(error)}`
  }
  delivery.rounds += 1
  delivery.round = undefined
  delivery.feedbackStopped = true
  checkpoint.phase = "stopped"
  checkpoint.stopReason = `${cause}${note}`
  await saveCheckpoint(deps.root, checkpoint)
  reportTaskStage(deps, INTEGRATION_CARD, "stopped", { note: "feedback round" })
  return stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: ` in ${roundName(count)}`,
    cause: checkpoint.stopReason,
    kept: `the plan checkout is back at the delivered head and nothing was pushed to the ${requestName(delivery)}; the round is counted and its feedback stays unanswered, so the next look after a resume finds it again`,
    planBranch: checkpoint.planBranch,
  })
}

export { answerFeedback, stopUnanswered }
