/**
 * Following a delivered request to its end: one look at the request of a run in review, and what
 * each answer does. A merged request lands the plan, a closed one stops the run, an open one changes
 * nothing, and changes requested are answered by a feedback round, which is a run.
 */
import { loadCheckpoint, saveCheckpoint } from "./checkpoint.ts"
import { withoutRemoteUrls } from "./deliveryFaults.ts"
import { type DeliveryLook, lookAtDelivery } from "./deliveryLook.ts"
import { landMergedRequest } from "./deliveryMerged.ts"
import { sameRequest } from "./deliveryRecord.ts"
import {
  closedRequestStop,
  lookFailure,
  type ReviewCheckpoint,
  requestName,
  requestStep,
  type Settlement,
  settlingStep,
  stoppedSettlement,
  underPlanLock,
  underRunLock,
} from "./deliverySettlement.ts"
import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import { stoppedReport } from "./factoryReport.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { restReview } from "./feedbackRoundState.ts"
import type { ChangeRequest } from "./forge.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { noop } from "./noop.ts"
import { type DeliveryService, deliveryService } from "./services.ts"

/** A failure delays the next watch lookup even though the caller still receives a normal report. */
interface DeliveryReport {
  readonly report: string
  readonly lookFailed?: string
  readonly retryAt?: number
}

/** What following a request in review came to: a report, or changes a feedback round answers. */
type DeliveryFollowing = DeliveryReport | { kind: "round" }

/** A look that a settlement answers without a role: every answer but changes requested. */
type SettledLook = Exclude<DeliveryLook, { kind: "changes" }>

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
 * Stop the run of a request closed without being merged, as any stop is recorded: the plan branch
 * and the delivery record keep the work (the checkout was removed when the request opened, and a
 * run attaches a fresh one), and running the plan again delivers it as a new request. The record
 * says the close was seen, so no mode resumes the run, and the next start a person asks for by
 * naming the plan may open a new request. The caller holds the run lock.
 */
async function closeRequestRun(deps: FactoryDeps, checkpoint: ReviewCheckpoint): Promise<string> {
  const { cause, kept } = closedRequestStop(checkpoint.delivery)
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  checkpoint.delivery.closed = true
  checkpoint.delivery.round = undefined
  checkpoint.delivery.feedbackStopped = undefined
  await saveCheckpoint(deps.root, checkpoint)
  return stoppedReport(deps.toolCalling, deps.plan.slug, {
    situation: "",
    cause,
    kept,
    planBranch: checkpoint.planBranch,
  })
}

/**
 * Settle what a look found on a run whose lock the caller holds, with `checkpoint` read under it:
 * land a merged request, stop the run of a closed one, and change nothing while it is open.
 */
async function settleLookedRequest(
  settlement: Settlement,
  look: SettledLook,
  checkpoint: ReviewCheckpoint,
): Promise<string> {
  switch (look.kind) {
    case "merged":
      return landMergedRequest(settlement, checkpoint)
    case "closed":
      return closeRequestRun(settlement.deps, checkpoint)
    default:
      if (checkpoint.phase !== "review") {
        await restReview(settlement.deps, checkpoint)
      }
      return openReport(settlement, checkpoint)
  }
}

/** Best-effort advance of the open delivery cursor while in review; skips silently if locked or no longer in review. */
async function advanceOpenCursor(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  cursor: string,
  boundary: readonly string[] | undefined,
): Promise<void> {
  if (deps.signal?.aborted) {
    return
  }
  try {
    await underPlanLock(
      deps,
      {
        step: requestStep(
          "Reading the request",
          "Saving how far the request's comments were read.",
        ),
        held: noop,
      },
      async () => {
        const current = await loadCheckpoint(deps.root, deps.plan.slug)
        const existingCursor = current?.delivery?.feedbackCursor
        if (
          current?.phase !== "review" ||
          !sameRequest(current.delivery, checkpoint.delivery) ||
          current.delivery.rounds !== checkpoint.delivery.rounds ||
          existingCursor !== checkpoint.delivery.feedbackCursor ||
          JSON.stringify(current.delivery.boundary) !==
            JSON.stringify(checkpoint.delivery.boundary) ||
          deps.signal?.aborted
        ) {
          return
        }
        current.delivery.feedbackCursor = cursor
        current.delivery.boundary = boundary
        current.delivery.answered = undefined
        await saveCheckpoint(deps.root, current)
        checkpoint.delivery.feedbackCursor = cursor
        checkpoint.delivery.boundary = boundary
        checkpoint.delivery.answered = undefined
      },
      { clearsLeftoverStop: false },
    )
  } catch (error) {
    if (deps.signal?.aborted) {
      throw error
    }
    appendDiagnostic(
      `open delivery cursor update for ${deps.plan.slug} failed: ${errorMessage(error)}`,
    )
  }
}

/** An open request needs no run lock unless a full look advanced the feedback cursor. */
async function settle(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  service: DeliveryService,
  look: SettledLook,
): Promise<string> {
  const settlement = { deps, checkpoint, service, request: look.request }
  if (look.kind === "open") {
    if (look.cursor !== undefined) {
      await advanceOpenCursor(deps, checkpoint, look.cursor, look.boundary)
    }
    return openReport(settlement, checkpoint)
  }
  return underRunLock(settlement, settlingStep(look.kind), (current) =>
    settleLookedRequest(settlement, look, current),
  )
}

async function withRequestOperation<T, Result>(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  handlers: {
    readonly read: (service: DeliveryService) => Promise<Result>
    readonly act: (service: DeliveryService, result: Result) => Promise<T>
    readonly existingService?: DeliveryService | undefined
  },
): Promise<T | DeliveryReport> {
  const { read, act, existingService } = handlers
  const { delivery } = checkpoint
  if (deps.signal?.aborted) {
    return { report: stoppedSettlement(deps, delivery, checkpoint.phase) }
  }
  let service: DeliveryService | undefined
  try {
    service = await deliveryService(deps, delivery, existingService)
    const result = await read(service)
    return await act(service, result)
  } catch (error) {
    if (deps.signal?.aborted) {
      return { report: stoppedSettlement(deps, delivery, checkpoint.phase) }
    }
    let cause = errorMessage(error)
    if (service !== undefined) {
      cause = withoutRemoteUrls(cause, {
        remote: deps.config.delivery?.remote ?? "",
        urls: [service.fetchUrl, service.pushUrl],
      })
    }
    deps.log(`${deps.plan.slug}: following ${requestName(delivery)} failed: ${cause}`)
    const report = lookFailure(checkpoint, cause)
    return {
      report,
      lookFailed: report,
      retryAt: HttpRequestError.retryTime(error),
    }
  }
}

/** Read only the request state on the forge (skipping feedback comments) with standard delivery fault handling. */
function withRequestRead<T>(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  handlers: {
    readonly act: (service: DeliveryService, request: ChangeRequest) => Promise<T>
    readonly existingService?: DeliveryService | undefined
  },
): Promise<T | DeliveryReport> {
  return withRequestOperation(deps, checkpoint, {
    ...handlers,
    read: (service) => service.forge.readRequest(checkpoint.delivery.number, deps.signal),
  })
}

/**
 * Look at the request of the run in review that `checkpoint` holds and hand the forge and what it
 * found to `act`. A stop or fault before the run changed returns a report and leaves it in review.
 * Only a fault delays the next look. No text or log line holds the remote's URL or a token.
 */
function withRequestLook<T>(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  handlers: {
    readonly act: (service: DeliveryService, look: DeliveryLook) => Promise<T>
    readonly existingService?: DeliveryService | undefined
  },
): Promise<T | DeliveryReport> {
  return withRequestOperation(deps, checkpoint, {
    ...handlers,
    read: (service) =>
      lookAtDelivery(service.forge, checkpoint.delivery, deps.config.baseBranch, deps.signal),
  })
}

/**
 * Look at the request of the run in review that `checkpoint` holds, and act on it: land the plan
 * when it merged, stop the run when it was closed, answer `round` when a trusted reviewer asked for
 * changes, which a feedback round answers as a run, and change nothing while it is open. The run
 * lock is taken only by a settlement that changes the run; a fault before the run changed is
 * reported as {@link withRequestLook} says.
 */
function followDelivery(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  existingService?: DeliveryService,
): Promise<DeliveryFollowing> {
  return withRequestLook(deps, checkpoint, {
    act: async (service, look): Promise<DeliveryFollowing> => {
      if (look.kind === "changes") {
        return { kind: "round" }
      }
      return { report: await settle(deps, checkpoint, service, look) }
    },
    existingService,
  })
}

/** Follow only a merge or closure when this watch cannot act on feedback. */
function followRequestState(
  deps: FactoryDeps,
  checkpoint: ReviewCheckpoint,
  existingService?: DeliveryService,
): Promise<DeliveryReport> {
  return withRequestRead(deps, checkpoint, {
    act: async (service, request) => ({
      report: await settle(deps, checkpoint, service, { kind: request.state, request }),
    }),
    existingService,
  })
}

export type { DeliveryReport }
export {
  closeRequestRun,
  followDelivery,
  followRequestState,
  settleLookedRequest,
  withRequestLook,
  withRequestRead,
}
