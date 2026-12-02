/**
 * The words for a run in review, whose delivered request awaits its merge: the reason every
 * surface shows, the note an unavailable action gives, and the refusal of a repair or recovery.
 */
import type { Checkpoint } from "./checkpointTypes.ts"
import { RUN_STATE_LABELS } from "./dashboardTypes.ts"
import { truncateReason } from "./dashboardWaveLabels.ts"
import { asRefusal } from "./errorMessage.ts"

/** What a run in review waits for, before the request's URL. */
const AWAITED_MERGE = "the merge of"

/** A review checkpoint always holds its delivery; this stands in only where the type cannot say so. */
const UNNAMED_REQUEST = "its request"

/** The refusal title of a plan whose delivered request awaits its merge. */
const IN_REVIEW_TITLE = "In review"

/** The checkpoint fields the words read; a reason read without a phase is never one of review. */
type ReviewFields = Partial<Pick<Checkpoint, "phase" | "delivery">>

/** The URL of the request a checkpoint in review awaits, or undefined for a checkpoint in any other phase. */
function awaitedRequest(checkpoint: ReviewFields | undefined): string | undefined {
  if (checkpoint?.phase !== "review") {
    return undefined
  }
  return checkpoint.delivery?.url ?? UNNAMED_REQUEST
}

/** The reason line of a run in review, `Awaiting the merge of <url>`, or undefined for any other run. */
function reviewReason(checkpoint: ReviewFields | undefined): string | undefined {
  const awaited = awaitedRequest(checkpoint)
  if (awaited === undefined) {
    return undefined
  }
  return `Awaiting ${AWAITED_MERGE} ${awaited}`
}

/**
 * Why a plan in review offers no start, resume, stop or retry: `in review: awaiting the merge of
 * <url>`, the URL bounded as every reason is.
 */
function inReviewNote(checkpoint: ReviewFields | undefined): string {
  const awaited = awaitedRequest(checkpoint) ?? UNNAMED_REQUEST
  return `${RUN_STATE_LABELS.review}: awaiting ${AWAITED_MERGE} ${truncateReason(awaited)}`
}

/**
 * The refusal of `action` (a recovery or a repair, which need a failed or stopped run) on a run in
 * review, naming the request it awaits; undefined for a run in any other phase.
 */
function inReviewRefusal(
  checkpoint: Pick<Checkpoint, "slug"> & ReviewFields,
  action: string,
): string | undefined {
  if (checkpoint.phase !== "review") {
    return undefined
  }
  return asRefusal(
    `${checkpoint.slug} is ${inReviewNote(checkpoint)}, and ${action} needs a failed or stopped run`,
  )
}

export type { ReviewFields }
export { IN_REVIEW_TITLE, inReviewNote, inReviewRefusal, reviewReason }
