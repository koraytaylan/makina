/** Finalize a completed intake item and keep the tracker's acknowledged progress across retries. */

import { trackerBackoffMs } from "./backoff.ts"
import { printableExcerpt } from "./excerpt.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { completionComment } from "./intakeComments.ts"
import {
  askedComment,
  askedTracker,
  type IntakeContext,
  nameOf,
  noticeOnce,
  recordItem,
  type TrackerFailure,
  tell,
} from "./intakeContext.ts"
import { saveIntakeRecord } from "./intakeRecord.ts"
import { type IntakeRecord, MAX_INTAKE_CAUSE_CHARACTERS } from "./intakeRecordShape.ts"
import { completionWarning, TRACKER_STATE_UNCHANGED } from "./intakeText.ts"
import type { IntakeStep } from "./intakeTypes.ts"
import { findSequentially } from "./sequential.ts"
import { sourceSkipsCompletion, type WorkItem } from "./workSource.ts"

const HTTP_CLIENT_ERROR_MIN = 400
const HTTP_SERVER_ERROR_MIN = 500
const HTTP_REQUEST_TIMEOUT = 408

/** A call of a close that the tracker refused: what was asked of it, and why it failed. */
interface CloseFailure extends TrackerFailure {
  readonly what: string
}

/** One call of an item's close: a refusal is logged, never noticed here, and returned. */
async function closeCall(
  context: IntakeContext,
  item: WorkItem,
  what: string,
  call: (signal: AbortSignal) => Promise<void>,
): Promise<CloseFailure | undefined> {
  const failure = await askedTracker(context, item, what, call)
  if (failure === undefined) {
    return undefined
  }
  return { what, ...failure }
}

/**
 * Save each acknowledged sub-item close before asking for the next one. Older records with the
 * completion comment already attempted reached it only after every sub-item close succeeded.
 */
async function closeParts(
  context: IntakeContext,
  item: WorkItem,
  record: IntakeRecord,
): Promise<{ progress: IntakeRecord; failure: CloseFailure | undefined }> {
  if (record.completionPosted === true) {
    return { progress: record, failure: undefined }
  }
  let progress = record
  const closed = record.closedPartCount ?? 0
  const pending = (record.parts ?? []).slice(closed)
  const failure = await findSequentially(pending, async (key, index) => {
    context.signal.throwIfAborted()
    const refused = await closeCall(context, item, `close its sub-item ${key}`, (signal) =>
      context.source.mark({ key, title: "", body: "", url: "" }, "done", signal),
    )
    if (refused !== undefined) {
      return refused
    }
    progress = { ...progress, closedPartCount: closed + index + 1 }
    await saveIntakeRecord(context.root, progress)
  })
  return { progress, failure }
}

/**
 * Post that the item's plans are complete, at most once: the record says so before anything is
 * posted, so a close that is tried again never posts the comment twice, and a comment the tracker
 * refused is lost. A cooldown before the first attempt leaves the comment pending.
 */
async function postCompletion(
  context: IntakeContext,
  record: IntakeRecord,
): Promise<{ posted: IntakeRecord; failure: CloseFailure | undefined }> {
  if (record.completionPosted === true) {
    return { posted: record, failure: undefined }
  }
  const marked: IntakeRecord = {
    ...record,
    completionPosted: true,
    completionDelivery: "unconfirmed",
  }
  await saveIntakeRecord(context.root, marked)
  const what = "post that its plans are complete"
  const { record: attempted, failure } = await askedComment(context, marked, {
    target: recordItem(record),
    what,
    text: completionComment(record.plans ?? [], record.parts ?? [], record.left ?? []),
  })
  let posted = attempted
  if (failure === undefined) {
    posted = { ...attempted, completionDelivery: "acknowledged" }
    await saveIntakeRecord(context.root, posted)
    return { posted, failure: undefined }
  }
  const { error } = failure
  if (error instanceof HttpRequestError && error.kind === "cooldown") {
    return { posted: record, failure: { what, ...failure } }
  }
  if (
    error instanceof HttpRequestError &&
    error.kind === "status" &&
    error.status !== undefined &&
    error.status >= HTTP_CLIENT_ERROR_MIN &&
    error.status < HTTP_SERVER_ERROR_MIN &&
    error.status !== HTTP_REQUEST_TIMEOUT
  ) {
    posted = { ...attempted, completionDelivery: "refused" }
  }
  return { posted, failure: { what, ...failure } }
}

/** The step of a close the tracker refused: the item stays approved, and the refusal is noticed once. */
async function closeRefused(
  context: IntakeContext,
  record: IntakeRecord,
  failure: CloseFailure,
): Promise<IntakeStep> {
  const item = recordItem(record)
  const { what, cause } = failure
  const failures = Math.min(Number.MAX_SAFE_INTEGER, (record.closeRetry?.failures ?? 0) + 1)
  const reason = printableExcerpt(`could not ${what}: ${cause}`, MAX_INTAKE_CAUSE_CHARACTERS)
  await noticeOnce(context, record, `Intake: closing ${nameOf(context, item)} failed: ${reason}`, {
    closeRetry: {
      failures,
      at: Math.max(
        Date.now() + trackerBackoffMs(failures),
        HttpRequestError.retryTime(failure.error) ?? 0,
      ),
      cause: reason,
    },
  })
  return { kind: "in-progress", item, plans: record.plans ?? [], cause }
}

/**
 * Finalize an item whose plans are complete: close its worked sub-items, comment, then apply any
 * configured completion transition. A refusal leaves the item approved and retains retry progress.
 */
async function closeItem(context: IntakeContext, record: IntakeRecord): Promise<IntakeStep> {
  const item = recordItem(record)
  const { progress, failure: unclosed } = await closeParts(context, item, record)
  if (unclosed !== undefined) {
    return await closeRefused(context, progress, unclosed)
  }
  context.signal.throwIfAborted()
  const { posted, failure } = await postCompletion(context, progress)
  if (failure !== undefined) {
    return await closeRefused(context, posted, failure)
  }
  const { closedPartCount: _parts, closeRetry: _retry, noticed: _noticed, ...completed } = posted
  const name = nameOf(context, item)
  const warning = completionWarning(posted.completionDelivery)
  const step = { item, plans: record.plans ?? [], ...(warning && { warning }) }
  if (sourceSkipsCompletion(context.config.source)) {
    await saveIntakeRecord(context.root, { ...completed, state: "completed" })
    await tell(context, `Intake: ${name} is implemented. ${TRACKER_STATE_UNCHANGED}.${warning}`)
    return { kind: "completed", ...step }
  }
  const refused = await closeCall(context, item, "mark it done", (signal) =>
    context.source.mark(item, "done", signal),
  )
  if (refused !== undefined) {
    return await closeRefused(context, posted, refused)
  }
  await saveIntakeRecord(context.root, { ...completed, state: "done" })
  await tell(context, `Intake: ${name} is complete and closed.${warning}`)
  return { kind: "closed", ...step }
}

export { closeItem }
