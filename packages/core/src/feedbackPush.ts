/**
 * The end of a feedback round whose answer independent review accepted: the final plan gates on the
 * answered tree, then the push of exactly the head they passed on, one comment on the request, and
 * the delivery record saved with the feedback handled.
 */

import { saveCheckpoint } from "./checkpoint.ts"
import { DeliveryFaultError } from "./deliveryFaultError.ts"
import { deliveryStep, type FaultScene } from "./deliveryFaults.ts"
import { rememberPosted } from "./deliveryRecord.ts"
import { REQUEST_NOUNS, type ReviewCheckpoint, requestName } from "./deliverySettlement.ts"
import { errorMessage } from "./errorMessage.ts"
import { publishProgress } from "./factoryActivity.ts"
import { runFinalGates } from "./factoryFinalGates.ts"
import { stoppedReport } from "./factoryReport.ts"
import {
  FAILING_GATE_OUTPUT_HEADING,
  IntegrationReviewStoppedError,
  runStopRequested,
} from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { discardStoppedRound } from "./feedbackRoundState.ts"
import {
  answeredComment,
  type RoundCount,
  roundDeliveredReport,
  roundName,
  unansweredComment,
} from "./feedbackText.ts"
import type { ReviewNote } from "./forge.ts"
import { shortOid } from "./git.ts"
import { pushCommit } from "./gitRemote.ts"
import { branchHead, revParse } from "./gitRepository.ts"
import { HostConfigurationRefusedError } from "./hostConfigurationRefusedError.ts"
import { type DeliveryService, deliveryService } from "./services.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"
import { hasCombinedTreeProof } from "./verificationScope.ts"

/** One round's answer on its way to the request. */
interface RoundAnswer {
  /** The round's dependencies: the plan as the plan checkout holds it, the round's stage note. */
  readonly deps: FactoryDeps
  readonly checkpoint: ReviewCheckpoint
  readonly count: RoundCount
  /** The notes the answer answers; empty for a round resumed after an interruption. */
  readonly notes: readonly ReviewNote[]
  /** The architect's report; empty for a round resumed after an interruption. */
  readonly report: string
}

/** Save the run stopped with `cause`, keeping the round's record so a resume carries it on. */
async function saveStopped(answer: RoundAnswer, cause: string): Promise<void> {
  const { deps, checkpoint } = answer
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(deps.root, checkpoint)
  reportTaskStage(deps, INTEGRATION_CARD, "stopped", { note: "feedback round" })
  deps.log(`feedback round stopped: ${cause}`)
}

/**
 * Stop the round whose answer the final plan gates refused: the reviewed answer stays on the plan
 * branch, unpushed, and its record says so, so a resume judges it with the gates again. One comment
 * tells the request; a comment that cannot be posted is logged.
 */
async function gatesRefused(
  answer: RoundAnswer,
  failure: { detail: string; evidence: string },
): Promise<string> {
  const { deps, checkpoint, count } = answer
  const cause = `the final plan gates did not pass on the answer to the review feedback: ${failure.detail}`
  await saveStopped(answer, cause)
  await postComment(
    answer,
    unansweredComment(deps.root, deps.plan.slug, { ...count, reason: cause }),
  ).catch((error: unknown) => deps.log(`${roundName(count)}: ${errorMessage(error)}`))
  return `${stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: ` in ${roundName(count)}`,
    cause,
    kept: `the reviewed answer stays on the plan branch and nothing was pushed to the ${requestName(checkpoint.delivery)}; resuming the plan runs the final plan gates on it again and pushes it once they pass`,
    planBranch: checkpoint.planBranch,
  })}\n${FAILING_GATE_OUTPUT_HEADING}\n${failure.evidence}`
}

/**
 * Stop the round whose delivered branch holds host configuration, which the final plan gates refuse to
 * judge: the run stops, never failed, with a cause worded for this state and the round discarded. A person's commit on the plan
 * branch is refused by the round's own proof of its commits, so the cause does not ask for one; it
 * names the exits that work, merging the request, which settles as any merged request, or closing it.
 */
async function hostConfigurationStopped(
  answer: RoundAnswer,
  refusal: HostConfigurationRefusedError,
): Promise<string> {
  const { deps, checkpoint, count } = answer
  const noun = REQUEST_NOUNS[checkpoint.delivery.forge]
  const cause = `refused: the delivered branch ${refusal.planBranch} changes ${refusal.rule}; no answer was pushed and the request is as it was. No feedback round can be delivered on a request that holds such a change: merge the ${noun} yourself if you want that change, or close it`
  // The answer was never pushed and never counted: the round is discarded, as a stop before its gates
  // does, so the run keeps no round and a merge of the request settles it like any merged request.
  await discardStoppedRound(deps, checkpoint)
  checkpoint.delivery.feedbackStopped = true
  await saveStopped(answer, cause)
  return stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: ` in ${roundName(count)}`,
    cause,
    kept: `the round's answer was discarded, uncounted, and nothing was pushed to the ${requestName(checkpoint.delivery)}; once you have merged the ${noun}, resuming the plan lands it`,
    planBranch: checkpoint.planBranch,
  })
}

/**
 * Judge an accepted answer at `head` with the final plan gates, through the code the end of a run
 * uses, and deliver the head they passed on.
 * @throws {IntegrationReviewStoppedError} When a stop is requested before or after the gates.
 */
async function gateAndDeliver(answer: RoundAnswer, head: string): Promise<string> {
  const { deps, checkpoint } = answer
  const { delivery, integrationWorktree } = checkpoint
  if (await runStopRequested(deps)) {
    throw new IntegrationReviewStoppedError()
  }
  deps.log(`${roundName(answer.count)}: the final plan gates judge the answer at ${shortOid(head)}`)
  let outcome: Awaited<ReturnType<typeof runFinalGates>>
  try {
    outcome = await runFinalGates(deps, checkpoint, integrationWorktree)
  } catch (error) {
    if (!(error instanceof HostConfigurationRefusedError) || (await runStopRequested(deps))) {
      throw error
    }
    return hostConfigurationStopped(answer, error)
  }
  if (await runStopRequested(deps)) {
    throw new IntegrationReviewStoppedError()
  }
  if (!outcome.ok) {
    return gatesRefused(answer, outcome)
  }
  delivery.round = {
    ...delivery.round,
    kept: outcome.head,
    gated: true,
    combinedTreeProof: hasCombinedTreeProof(outcome.gates),
  }
  await saveCheckpoint(deps.root, checkpoint)
  return deliverAnswer(answer, outcome.head)
}

/** The scene a fault of this round's delivery names, before its forge is known. */
function roundScene(answer: RoundAnswer, head: string): FaultScene {
  const { deps, checkpoint } = answer
  return {
    remote: deps.config.delivery?.remote ?? "",
    urls: [],
    baseBranch: deps.config.baseBranch,
    branch: checkpoint.delivery.branch,
    commit: head,
  }
}

/**
 * Post `text` on the round's request through the delivery service the settings name, and save the id
 * of the note it became in the delivery record, so no later look reads it as a reviewer's. A crash
 * between the post and the save leaves a comment that a later round quotes among its notes.
 */
async function postComment(
  answer: RoundAnswer,
  text: string,
  existingService?: DeliveryService,
): Promise<void> {
  const { deps, checkpoint } = answer
  const scene = roundScene(answer, checkpoint.delivery.head)
  const service = await deliveryStep("service", scene, () =>
    deliveryService(deps, checkpoint.delivery, existingService),
  )
  const known: FaultScene = {
    ...scene,
    urls: [service.pushUrl, service.fetchUrl],
    forge: { name: service.forge.name, noun: service.forge.requestNoun, settings: service.kind },
  }
  const posted = await deliveryStep("comment", known, () =>
    service.forge.comment(checkpoint.delivery.number, text, deps.signal),
  )
  rememberPosted(checkpoint.delivery, posted)
  await saveCheckpoint(deps.root, checkpoint)
}

/**
 * Refuse a push of anything but the head the gates passed on: the plan branch and the plan checkout
 * must both be there, and the request's branch must not be the base branch.
 */
async function assertPushable(answer: RoundAnswer, head: string): Promise<void> {
  const { deps, checkpoint } = answer
  const { branch } = checkpoint.delivery
  if (branch === deps.config.baseBranch) {
    throw new DeliveryFaultError(
      `the request's branch ${branch} is the base branch, and makina never pushes to the base branch`,
    )
  }
  const tip = await branchHead(deps.root, checkpoint.planBranch)
  const checkout = await revParse(checkpoint.integrationWorktree, "HEAD")
  if (tip !== head || checkout !== head) {
    throw new DeliveryFaultError(
      `the plan branch ${checkpoint.planBranch} is at ${shortOid(tip)} (plan checkout ${shortOid(checkout)}), not the answer ${shortOid(head)} the final plan gates passed on; nothing was pushed`,
    )
  }
}

/** Push `head` to the request's branch by URL, never forced. */
async function pushAnswer(answer: RoundAnswer, head: string): Promise<DeliveryService> {
  const { deps, checkpoint } = answer
  const scene = roundScene(answer, head)
  await assertPushable(answer, head)
  const service = await deliveryStep("service", scene, () =>
    deliveryService(deps, checkpoint.delivery),
  )
  const known: FaultScene = {
    ...scene,
    urls: [service.pushUrl, service.fetchUrl],
    forge: { name: service.forge.name, noun: service.forge.requestNoun, settings: service.kind },
  }
  await deliveryStep("push", known, () =>
    pushCommit(
      deps.root,
      { url: service.pushUrl, commit: head, branch: checkpoint.delivery.branch },
      deps.signal,
    ),
  )
  return service
}

/**
 * Deliver the answer at `head`, which independent review accepted and the final plan gates passed
 * on: push it, comment once on the request, then save the delivery record with the new head, the
 * round counted and the cursor moved past the feedback it answers, back in review. A crash before
 * that save leaves the round's record, so a resume pushes the same head again (a fast-forward or
 * nothing) and repeats at most the comment. A push the remote refuses is a stop with its cause that
 * keeps the record; a comment that cannot be posted is a stop too, but the record already says the
 * feedback was handled, since the request holds the answer.
 * @throws {Error} A stop or an error that is not a delivery fault, for the round's own settlement.
 */
async function deliverAnswer(answer: RoundAnswer, head: string): Promise<string> {
  const { deps, checkpoint, count } = answer
  const { delivery } = checkpoint
  reportTaskStage(deps, INTEGRATION_CARD, "deliver")
  const startedAt = Date.now()
  await publishProgress(deps, {
    stage: "delivering",
    label: `pushing the answer of ${roundName(count)}`,
    completed: 0,
    total: 1,
    startedAt,
  })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `${roundName(count)}: pushing ${shortOid(head)} to ${delivery.branch} on the remote ${deps.config.delivery?.remote ?? ""} and commenting on the ${requestName(delivery)}.`,
    { stage: "delivering" },
  )
  let service: DeliveryService
  try {
    service = await pushAnswer(answer, head)
  } catch (error) {
    if (!(error instanceof DeliveryFaultError) || (await runStopRequested(deps))) {
      throw error
    }
    await saveStopped(answer, error.message)
    return stoppedReport(deps.toolCalling, deps.plan.slug, {
      situation: ` while pushing ${roundName(count)}`,
      cause: error.message,
      kept: "the independently reviewed answer stays on the plan branch, unpushed; resuming the plan pushes it",
      planBranch: checkpoint.planBranch,
    })
  }
  return recordAnswered(answer, head, await commentFault(answer, head, service))
}

/** Post the answered comment; the cause of a comment that could not be posted, or undefined. */
async function commentFault(
  answer: RoundAnswer,
  head: string,
  service?: DeliveryService,
): Promise<string | undefined> {
  const { deps, checkpoint, count } = answer
  const text = answeredComment(deps.root, {
    ...count,
    head,
    branch: checkpoint.delivery.branch,
    combinedTreeProof: checkpoint.delivery.round?.combinedTreeProof,
    notes: answer.notes,
    report: answer.report,
  })
  try {
    await postComment(answer, text, service)
    return undefined
  } catch (error) {
    if (error instanceof DeliveryFaultError) {
      return error.message
    }
    if (await runStopRequested(deps)) {
      return `the comment on the request was not posted: the run was stopped (${errorMessage(error)})`
    }
    throw error
  }
}

/** Save the feedback as handled at `head`, in review or stopped by a comment's `fault`; the report. */
async function recordAnswered(
  answer: RoundAnswer,
  head: string,
  fault: string | undefined,
): Promise<string> {
  const { deps, checkpoint, count } = answer
  const { delivery } = checkpoint
  const cursor = delivery.round?.cursor ?? delivery.feedbackCursor
  delivery.head = head
  delivery.rounds += 1
  delivery.feedbackCursor = cursor
  delivery.boundary = delivery.round?.boundary
  delivery.answered = delivery.round?.answered
  const combinedTreeProof = delivery.round?.combinedTreeProof
  delivery.round = undefined
  if (fault !== undefined) {
    delivery.feedbackStopped = true
    await saveStopped(answer, fault)
    return stoppedReport(deps.toolCalling, deps.plan.slug, {
      situation: ` after pushing ${roundName(count)}`,
      cause: fault,
      kept: `the ${requestName(delivery)} holds the answer at ${shortOid(head)} and its feedback counts as answered; resuming the plan rests it in review again`,
      planBranch: checkpoint.planBranch,
    })
  }
  delivery.feedbackStopped = undefined
  checkpoint.phase = "review"
  checkpoint.stopReason = undefined
  await saveCheckpoint(deps.root, checkpoint)
  reportTaskStage(deps, INTEGRATION_CARD, "done", { note: "in review" })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Plan ${deps.plan.slug}: ${requestName(delivery)} updated by ${roundName(count)}.`,
    { stage: "delivering" },
  )
  return roundDeliveredReport(deps.plan.slug, {
    ...count,
    combinedTreeProof,
    request: requestName(delivery),
    head,
    branch: delivery.branch,
    baseBranch: deps.config.baseBranch,
  })
}

export { deliverAnswer, gateAndDeliver, postComment }
