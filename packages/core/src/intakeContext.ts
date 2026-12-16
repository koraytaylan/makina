/** What every intake step shares: its context, the conversation's notices, the tracker's calls and the block. */

import { IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { blockedComment, RETAKEN_ON_CHANGE } from "./intakeComments.ts"
import { saveIntakeRecord } from "./intakeRecord.ts"
import {
  type IntakeRecord,
  MAX_INTAKE_CAUSE_CHARACTERS,
  withNoted,
  withPostedId,
} from "./intakeRecordShape.ts"
import { itemName, postableText, postedRoleText, toldText } from "./intakeText.ts"
import type { IntakeInputs, IntakeStep } from "./intakeTypes.ts"
import { sha256Hex } from "./sha256.ts"
import type { WorkItem } from "./workSource.ts"

/** The inputs of one step with the source settings it reads. */
interface IntakeContext extends IntakeInputs {
  /** `source.approve = "automatic"`: the item's own planning branch is approved in code. */
  readonly automatic: boolean
  /** The earliest deferred item encountered this pass, if no independent work can start. */
  deferred?: Extract<IntakeStep, { kind: "deferred" }>
}

/** The item a record names, for the tracker calls that need only its key, and for the step's result. */
function recordItem(record: IntakeRecord): WorkItem {
  return { key: record.key, title: record.title, body: "", url: record.url }
}

/**
 * The fields that name the item, its reading attempts, the sub-items it was read with and the ones
 * left out of its work, the ids of the comments posted on it and the comments posted once, without
 * what any one state adds.
 */
function itemFields(
  record: IntakeRecord,
): Pick<
  IntakeRecord,
  | "source"
  | "tracker"
  | "key"
  | "url"
  | "title"
  | "digest"
  | "attempts"
  | "parts"
  | "left"
  | "leftReasons"
  | "posted"
  | "noted"
> {
  const { source, key, url, title, digest, attempts, parts, left, leftReasons, posted, noted } =
    record
  return {
    source,
    tracker: record.tracker,
    key,
    url,
    title,
    digest,
    attempts,
    ...(parts !== undefined && { parts }),
    ...(left !== undefined && { left }),
    ...(leftReasons !== undefined && { leftReasons }),
    ...(posted !== undefined && { posted }),
    ...(noted !== undefined && { noted }),
  }
}

function nameOf(context: IntakeContext, item: Pick<WorkItem, "key" | "title">): string {
  return itemName(context.source.name, item)
}

/** Give the conversation one notice; a notice that cannot be delivered is logged, never fatal. */
async function tell(context: IntakeContext, text: string): Promise<void> {
  try {
    await context.notice(text)
  } catch (error) {
    context.log(`intake notice was not delivered: ${errorMessage(error)}`)
  }
}

/**
 * Tell the tracker something about `item` through `call`. A failure is logged and its cause
 * returned, since the record, not the tracker, holds what makina did; a stop is rethrown. The cause
 * is for the log and the conversation and is never posted, so it keeps the path of the request
 * that was refused.
 */
async function askedTracker(
  context: IntakeContext,
  item: Pick<WorkItem, "key" | "title">,
  what: string,
  call: (signal: AbortSignal) => Promise<void>,
): Promise<string | undefined> {
  try {
    await call(context.signal)
    return undefined
  } catch (error) {
    context.signal.throwIfAborted()
    const cause = toldText(errorMessage(error))
    context.log(`intake could not ${what} on ${context.source.name} item ${item.key}: ${cause}`)
    return cause
  }
}

/** {@link askedTracker}, with a failure also noticed in the conversation, each time it happens. */
async function toldTracker(
  context: IntakeContext,
  item: Pick<WorkItem, "key" | "title">,
  what: string,
  call: (signal: AbortSignal) => Promise<void>,
): Promise<string | undefined> {
  const cause = await askedTracker(context, item, what, call)
  if (cause !== undefined) {
    await tell(context, `Intake: could not ${what} on ${nameOf(context, item)}: ${cause}`)
  }
  return cause
}

/** The item a comment is posted on: only its key is read, and a sub-item is named by it alone. */
type CommentTarget = Pick<WorkItem, "key" | "title" | "body" | "url">

/** A comment to post: where, what it is for in a failure's words, and its text. */
interface CommentRequest {
  readonly target: CommentTarget
  readonly what: string
  readonly text: string
}

/** What a comment's posting came to: the record, with the comment's id when the tracker gave one, and a refusal's cause. */
interface PostedComment {
  readonly error?: unknown
  readonly record: IntakeRecord
  readonly cause: string | undefined
}

/**
 * Post `text` on `target`, through `ask` (which says how a refusal is reported), and keep the id the
 * tracker gave the comment in the record, saved at once, so no later reading of the item takes the
 * comment for a person's. A refusal is `ask`'s to report and leaves the record as it was.
 */
async function postComment(
  context: IntakeContext,
  record: IntakeRecord,
  comment: Pick<CommentRequest, "target" | "text">,
  ask: (call: (signal: AbortSignal) => Promise<void>) => Promise<string | undefined>,
): Promise<PostedComment> {
  const answer: { id?: string | undefined; error?: unknown } = {}
  const cause = await ask(async (signal) => {
    try {
      answer.id = await context.source.comment(comment.target, comment.text, signal)
    } catch (error) {
      answer.error = error
      throw error
    }
  })
  if (cause !== undefined || answer.id === undefined) {
    return { record, cause, error: answer.error }
  }
  const posted = withPostedId(record, answer.id)
  if (posted !== record) {
    await saveIntakeRecord(context.root, posted)
  }
  return { record: posted, cause }
}

/**
 * Post `text` on `target` as {@link toldTracker} tells the tracker something: a refusal is logged
 * and noticed. Answers the record with the comment's id kept.
 */
async function commentedOnTracker(
  context: IntakeContext,
  record: IntakeRecord,
  comment: CommentRequest,
): Promise<IntakeRecord> {
  const posted = await postComment(context, record, comment, (call) =>
    toldTracker(context, comment.target, comment.what, call),
  )
  return posted.record
}

/** Post `text` on `target` as {@link askedTracker} asks the tracker: a refusal is logged and returned, never noticed. */
function askedComment(
  context: IntakeContext,
  record: IntakeRecord,
  comment: CommentRequest,
): Promise<PostedComment> {
  return postComment(context, record, comment, (call) =>
    askedTracker(context, comment.target, comment.what, call),
  )
}

/**
 * Post a comment as {@link commentedOnTracker} does, at most once: the record keeps the digest of
 * the target's key and the text before the comment is posted, so a step that runs again, or an item
 * taken again, never posts the same text on the same target twice, and a comment the tracker
 * refused is lost. Answers the record as saved.
 */
async function commentedOnce(
  context: IntakeContext,
  record: IntakeRecord,
  comment: CommentRequest,
): Promise<IntakeRecord> {
  const digest = sha256Hex(`${comment.target.key}\n${comment.text}`)
  if (record.noted?.includes(digest) === true) {
    return record
  }
  const noted = withNoted(record, digest)
  await saveIntakeRecord(context.root, noted)
  return await commentedOnTracker(context, noted, comment)
}

/**
 * Give a notice about `record` unless it is the one last given, and remember it in the record. The
 * retry, when given, is saved even when the notice did not change. A long cause is bounded.
 */
async function noticeOnce(
  context: IntakeContext,
  record: IntakeRecord,
  text: string,
  retry?: Pick<IntakeRecord, "closeRetry" | "approvalRetry">,
): Promise<IntakeRecord> {
  const notice = excerpt(text, MAX_INTAKE_CAUSE_CHARACTERS)
  if (record.noticed === notice && retry === undefined) {
    return record
  }
  const noticed = { ...record, noticed: notice, ...retry }
  await saveIntakeRecord(context.root, noticed)
  if (record.noticed !== notice) {
    await tell(context, notice)
  }
  return noticed
}

/** Who wrote a block's cause: the host itself, or a reading role whose words the cause may hold. */
type CauseAuthor = "host" | "role"

/**
 * Record the item as blocked with `cause`, then say so on the item and in the conversation. The
 * item is told the host's own cause as the host wrote it, so a sub-item it names stays a reference;
 * a cause `author` says may hold a reading role's words is posted in the form that lets no name in
 * it notify anyone and no reference in it link another item. It is read again only once its
 * title, its body or its sub-items change, or a person asks for it again.
 */
async function blockItem(
  context: IntakeContext,
  record: IntakeRecord,
  cause: string,
  author: CauseAuthor = "host",
): Promise<IntakeStep> {
  const postable = postableText(context.root, cause)
  const blocked: IntakeRecord = {
    ...itemFields(record),
    state: "blocked",
    cause: postable,
    ...(record.cycleCheck !== undefined && { cycleCheck: record.cycleCheck }),
  }
  await saveIntakeRecord(context.root, blocked)
  const item = recordItem(record)
  let posted = postable
  if (author === "role") {
    posted = postedRoleText(context.root, cause)
  }
  await commentedOnce(context, blocked, {
    target: item,
    what: "post why it is blocked",
    text: blockedComment(posted),
  })
  await tell(
    context,
    `Intake: ${nameOf(context, item)} is blocked: ${postable}. ${RETAKEN_ON_CHANGE} /${IMPLEMENT_COMMAND_NAME} ${record.key} asks for it again.`,
  )
  return { kind: "blocked", item, cause: postable }
}

export type { CommentRequest, CommentTarget, IntakeContext, PostedComment }
export {
  askedComment,
  askedTracker,
  blockItem,
  commentedOnce,
  commentedOnTracker,
  itemFields,
  nameOf,
  noticeOnce,
  recordItem,
  tell,
  toldTracker,
}
