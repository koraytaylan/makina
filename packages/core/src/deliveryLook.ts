/** One look at a delivered request: where it stands on its forge, read without a lock, a role or a change. */
import { DeliveryFaultError } from "./deliveryFaultError.ts"
import type { DeliveryRecord } from "./deliveryRecord.ts"
import type { ChangeRequest, Forge, ReviewFeedback } from "./forge.ts"

/** Where a delivered request stands, and what its answer asks of makina. */
type DeliveryLook =
  /** Still open, and no trusted reviewer asked for changes after the cursor. */
  | {
      kind: "open"
      request: ChangeRequest
      cursor?: string
      boundary?: readonly string[] | undefined
    }
  /** Open, and a trusted reviewer asked for changes after the cursor. */
  | { kind: "changes"; request: ChangeRequest; feedback: ReviewFeedback }
  | { kind: "merged"; request: ChangeRequest }
  /** Closed without being merged. */
  | { kind: "closed"; request: ChangeRequest }

function assertRequestTarget(request: ChangeRequest, base: string): void {
  if (request.target !== base) {
    throw new DeliveryFaultError(
      `request ${request.number} targets ${request.target} instead of ${base}. Retarget the request to ${base} before continuing`,
    )
  }
}

/**
 * Read the delivered request and, while it is open, its trusted feedback after
 * `delivery.feedbackCursor`, without the notes `delivery.posted` names, which makina posted itself.
 * It takes no lock, starts no role and changes nothing.
 * @throws {Error} A mismatched open target or the forge adapter's own failure.
 */
async function lookAtDelivery(
  forge: Forge,
  delivery: DeliveryRecord,
  base: string,
  signal?: AbortSignal,
): Promise<DeliveryLook> {
  const request = await forge.readRequest(delivery.number, signal)
  if (request.state === "merged") {
    return { kind: "merged", request }
  }
  if (request.state === "closed") {
    return { kind: "closed", request }
  }
  assertRequestTarget(request, base)
  const past = {
    after: delivery.feedbackCursor,
    answered: delivery.answered,
    boundary: delivery.boundary,
    own: delivery.posted ?? [],
  }
  const feedback = await forge.feedback(delivery.number, past, signal)
  if (feedback.changesRequested) {
    return { kind: "changes", request, feedback }
  }
  if (
    feedback.notes.length === 0 &&
    feedback.cursor !== undefined &&
    (feedback.cursor !== delivery.feedbackCursor ||
      feedback.boundary?.length !== delivery.boundary?.length)
  ) {
    return { kind: "open", request, cursor: feedback.cursor, boundary: feedback.boundary }
  }
  return { kind: "open", request }
}

export type { DeliveryLook }
export { assertRequestTarget, lookAtDelivery }
