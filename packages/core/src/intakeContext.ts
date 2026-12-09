/** What every intake step shares: its context, the conversation's notices, the tracker's calls and the block. */
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { blockedComment, RETAKEN_ON_CHANGE } from "./intakeComments.ts"
import { saveIntakeRecord } from "./intakeRecord.ts"
import {
  type IntakeRecord,
  type IntakeSourceKind,
  MAX_INTAKE_CAUSE_CHARACTERS,
} from "./intakeRecordShape.ts"
import { itemName, postableText, postedRoleText, toldText } from "./intakeText.ts"
import type { IntakeInputs, IntakeStep } from "./intakeTypes.ts"
import type { WorkItem } from "./workSource.ts"

/** The inputs of one step with the source settings it reads. */
interface IntakeContext extends IntakeInputs {
  readonly kind: IntakeSourceKind
  /** `source.approve = "automatic"`: the item's own planning branch is approved in code. */
  readonly automatic: boolean
}

/** The item a record names, for the tracker calls that need only its key, and for the step's result. */
function recordItem(record: IntakeRecord): WorkItem {
  return { key: record.key, title: record.title, body: "", url: record.url }
}

/**
 * The fields that name the item, its planning attempts and the sub-items it was planned with,
 * without what any one state adds.
 */
function itemFields(
  record: IntakeRecord,
): Pick<IntakeRecord, "source" | "key" | "url" | "title" | "digest" | "attempts" | "parts"> {
  const { source, key, url, title, digest, attempts, parts } = record
  return { source, key, url, title, digest, attempts, ...(parts !== undefined && { parts }) }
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

/**
 * Give a notice about `record` unless it is the one last given, and remember it in the record. The
 * notice is `text` within the bound a record keeps, so a long cause is still saved and said once.
 */
async function noticeOnce(
  context: IntakeContext,
  record: IntakeRecord,
  text: string,
): Promise<IntakeRecord> {
  const notice = excerpt(text, MAX_INTAKE_CAUSE_CHARACTERS)
  if (record.noticed === notice) {
    return record
  }
  const noticed = { ...record, noticed: notice }
  await saveIntakeRecord(context.root, noticed)
  await tell(context, notice)
  return noticed
}

/** Who wrote a block's cause: the host itself, or a planning role whose words the cause may hold. */
type CauseAuthor = "host" | "role"

/**
 * Record the item as blocked with `cause`, then say so on the item and in the conversation. The
 * item is told the host's own cause as the host wrote it, so a sub-item it names stays a reference;
 * a cause `author` says may hold a planning role's words is posted in the form that lets no name in
 * it notify anyone and no reference in it link another item. It is taken again only once its
 * title, its body or its sub-items change.
 */
async function blockItem(
  context: IntakeContext,
  record: IntakeRecord,
  cause: string,
  author: CauseAuthor = "host",
): Promise<IntakeStep> {
  const postable = postableText(context.root, cause)
  await saveIntakeRecord(context.root, { ...itemFields(record), state: "blocked", cause: postable })
  const item = recordItem(record)
  let posted = postable
  if (author === "role") {
    posted = postedRoleText(context.root, cause)
  }
  await toldTracker(context, item, "post why it is blocked", (signal) =>
    context.source.comment(item, blockedComment(posted), signal),
  )
  await tell(
    context,
    `Intake: ${nameOf(context, item)} is blocked: ${postable}. ${RETAKEN_ON_CHANGE}`,
  )
  return { kind: "blocked", item, cause: postable }
}

export type { IntakeContext }
export { askedTracker, blockItem, itemFields, nameOf, noticeOnce, recordItem, tell, toldTracker }
