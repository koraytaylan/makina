/**
 * A person's start of a delivered plan reads its request from the service before anything else,
 * with no run lock and no run: this puts that look on the Now view for as long as it lasts.
 */
import type { Checkpoint } from "./checkpointTypes.ts"
import type { DeliveryReport } from "./deliverySettle.ts"
import { type ReviewCheckpoint, requestName } from "./deliverySettlement.ts"
import { errorMessage, refusalReason } from "./errorMessage.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { startOperation } from "./operation.ts"
import type { OperationOutcome } from "./operationCards.ts"

/** Whether a start of `saved` asks the service about its request before anything else. */
function looksAtRequest(saved: Checkpoint | undefined): saved is ReviewCheckpoint {
  return saved?.delivery !== undefined && (saved.phase === "review" || saved.phase === "stopped")
}

/**
 * `answer` a start of the plan saved as `saved`: with its look on the view when a person's start,
 * not a mode's (`byMode`), reads a delivered request.
 */
function answeringWithLook(
  deps: FactoryDeps,
  byMode: boolean | undefined,
  saved: Checkpoint | undefined,
  answer: () => Promise<DeliveryReport | undefined>,
): Promise<DeliveryReport | undefined> {
  if (byMode || !looksAtRequest(saved)) {
    return answer()
  }
  return showingLook(deps, saved, answer)
}

/**
 * Answer a person's start of a delivered plan with its look on the view from the start to the
 * answer. A look that could not read the request stays there with its cause and looks again at a
 * press.
 */
async function showingLook(
  deps: FactoryDeps,
  saved: ReviewCheckpoint,
  answer: () => Promise<DeliveryReport | undefined>,
): Promise<DeliveryReport | undefined> {
  const { slug } = deps.plan
  const operation = await startOperation(
    deps.root,
    {
      name: "Request check",
      running: "Checking request",
      title: slug,
      note: `Reading the ${requestName(saved.delivery)}.`,
      plans: [slug],
      stoppable: false,
    },
    deps.log,
  )
  let failure: string | undefined
  try {
    const answered = await answer()
    failure = answered?.lookFailed
    return answered
  } catch (error) {
    failure = errorMessage(error)
    throw error
  } finally {
    let outcome: OperationOutcome | undefined
    if (failure !== undefined && !deps.signal?.aborted) {
      outcome = {
        state: "failed",
        cause: refusalReason(failure),
        retry: { kind: "check", label: "check again", target: slug },
      }
    }
    await operation.settle(outcome)
  }
}

export { answeringWithLook }
