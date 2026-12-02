/**
 * Following a delivered request to its end: one look at the request of a run in review, and what
 * each answer does. A merged request lands the plan, a closed one stops the run, an open one changes
 * nothing, and changes requested go to a feedback round.
 */
import { saveCheckpoint } from "./checkpoint.ts"
import { countOf } from "./countText.ts"
import { withoutRemoteUrls } from "./deliveryFaults.ts"
import { type DeliveryLook, lookAtDelivery } from "./deliveryLook.ts"
import { settleMergedRequest } from "./deliveryMerged.ts"
import {
  lookFailure,
  REQUEST_NOUNS,
  type ReviewCheckpoint,
  requestName,
  type Settlement,
  stoppedSettlement,
  underRunLock,
} from "./deliverySettlement.ts"
import { errorMessage } from "./errorMessage.ts"
import { stoppedReport } from "./factoryReport.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { type DeliveryService, deliveryService } from "./services.ts"

/** A request with changes asked, as the look found it, for the round that answers it. */
type ChangesLook = Extract<DeliveryLook, { kind: "changes" }>

/**
 * Answer the changes a trusted reviewer asked for on the request of a run in review.
 *
 * The feedback round is not built yet: this reports that the plan waits, and is the one place the
 * round replaces. It changes nothing.
 */
function runFeedbackRound(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  look: ChangesLook,
): Promise<string> {
  return Promise.resolve(
    `nothing to run: plan ${deps.plan.slug} is in review; changes were requested on ${checkpoint.delivery.url} (${countOf(look.feedback.notes.length, "note")})`,
  )
}

/** The report of a request that is still open; nothing changes. */
function openReport(settlement: Settlement, checkpoint: ReviewCheckpoint): string {
  const { deps, service, request } = settlement
  let conflict = ""
  if (request.conflicted === true) {
    conflict = ` and conflicts with ${deps.config.baseBranch}: resolve the conflict on ${service.forge.name}`
  }
  return `nothing to run: plan ${deps.plan.slug} is in review; ${requestName(checkpoint.delivery)} is open${conflict}`
}

/**
 * Stop the run of a request closed without being merged, under the run lock and as any stop is
 * recorded: the plan branch, the integration checkout and the delivery record keep the work, and
 * running the plan again delivers it as a new request.
 */
function settleClosedRequest(settlement: Settlement): Promise<string> {
  const { deps } = settlement
  return underRunLock(settlement, async (checkpoint) => {
    const name = requestName(checkpoint.delivery)
    const cause = `the ${name} was closed without being merged`
    checkpoint.phase = "stopped"
    checkpoint.stopReason = cause
    await saveCheckpoint(deps.root, checkpoint)
    return stoppedReport(deps.toolCalling, deps.plan.slug, {
      situation: "",
      cause,
      kept: `the plan is not landed and its delivery record is kept; running it again delivers it as a new ${REQUEST_NOUNS[checkpoint.delivery.forge]}`,
      planBranch: checkpoint.planBranch,
    })
  })
}

/** Act on what the look found; see {@link followDelivery}. */
function settle(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  service: DeliveryService,
  look: DeliveryLook,
): Promise<string> {
  const settlement = { deps, checkpoint, service, request: look.request }
  switch (look.kind) {
    case "merged":
      return settleMergedRequest(settlement)
    case "closed":
      return settleClosedRequest(settlement)
    case "changes":
      return runFeedbackRound(deps, checkpoint, look)
    default:
      return Promise.resolve(openReport(settlement, checkpoint))
  }
}

/**
 * Look at the request of the run in review that `checkpoint` holds, and act on it: land the plan
 * when it merged, stop the run when it was closed, hand changes a trusted reviewer asked for to the
 * feedback round, and change nothing while it is open. The run lock is taken only by a settlement
 * that changes the run. A forge, network or Git fault before the run changed leaves it in review and
 * reports a refusal, never a run outcome; no report or log line holds the remote's URL or a token.
 * @returns The report for the invoking conversation.
 */
async function followDelivery(deps: FactoryDeps, checkpoint: ReviewCheckpoint): Promise<string> {
  const { delivery } = checkpoint
  if (deps.signal?.aborted) {
    return stoppedSettlement(deps, delivery)
  }
  let service: DeliveryService | undefined
  try {
    service = await deliveryService({ root: deps.root, config: deps.config })
    const look = await lookAtDelivery(service.forge, delivery, deps.signal)
    return await settle(deps, checkpoint, service, look)
  } catch (error) {
    if (deps.signal?.aborted) {
      return stoppedSettlement(deps, delivery)
    }
    let cause = errorMessage(error)
    if (service !== undefined) {
      cause = withoutRemoteUrls(cause, {
        remote: deps.config.delivery?.remote ?? "",
        urls: [service.fetchUrl, service.pushUrl],
      })
    }
    deps.log(`${deps.plan.slug}: following ${requestName(delivery)} failed: ${cause}`)
    return lookFailure(deps.plan.slug, delivery, cause)
  }
}

export { followDelivery, runFeedbackRound }
