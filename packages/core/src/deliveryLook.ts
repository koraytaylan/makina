/** One look at a delivered request: where it stands on its forge, read without a lock, a role or a change. */
import type { DeliveryRecord } from "./deliveryRecord.ts"
import type { ChangeRequest, Forge, ReviewFeedback } from "./forge.ts"

/** Where a delivered request stands, and what its answer asks of makina. */
type DeliveryLook =
  /** Still open, and no trusted reviewer asked for changes after the cursor. */
  | { kind: "open"; request: ChangeRequest; cursor?: string }
  /** Open, and a trusted reviewer asked for changes after the cursor. */
  | { kind: "changes"; request: ChangeRequest; feedback: ReviewFeedback }
  | { kind: "merged"; request: ChangeRequest }
  /** Closed without being merged. */
  | { kind: "closed"; request: ChangeRequest }

/**
 * Read the delivered request and, while it is open, its trusted feedback after
 * `delivery.feedbackCursor`, without the notes `delivery.posted` names, which makina posted itself.
 * It takes no lock, starts no role and changes nothing.
 * @throws {Error} The forge adapter's own failure, unchanged.
 */
async function lookAtDelivery(
  forge: Forge,
  delivery: DeliveryRecord,
  signal?: AbortSignal,
): Promise<DeliveryLook> {
  const request = await forge.readRequest(delivery.number, signal)
  if (request.state === "merged") {
    return { kind: "merged", request }
  }
  if (request.state === "closed") {
    return { kind: "closed", request }
  }
  const past = {
    after: delivery.feedbackCursor,
    answered: delivery.answered,
    own: delivery.posted ?? [],
  }
  const feedback = await forge.feedback(delivery.number, past, signal)
  if (feedback.changesRequested) {
    return { kind: "changes", request, feedback }
  }
  if (
    feedback.notes.length === 0 &&
    feedback.cursor !== undefined &&
    feedback.cursor !== delivery.feedbackCursor
  ) {
    return { kind: "open", request, cursor: feedback.cursor }
  }
  return { kind: "open", request }
}

export type { DeliveryLook }
export { lookAtDelivery }
