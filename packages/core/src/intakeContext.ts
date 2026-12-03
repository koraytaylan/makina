/** What every intake step shares: its context, the conversation's notices, the tracker's calls and the block. */
import { errorMessage } from "./errorMessage.ts"
import { saveIntakeRecord } from "./intakeRecord.ts"
import type { IntakeRecord, IntakeSourceKind } from "./intakeRecordShape.ts"
import { itemName, postableText } from "./intakeText.ts"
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
 * Tell the tracker something about `item` through `call`. A failure is logged and noticed, and its
 * cause returned, since the record, not the tracker, holds what makina did; a stop is rethrown.
 */
async function toldTracker(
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
    const cause = postableText(context.root, errorMessage(error))
    context.log(`intake could not ${what} on ${context.source.name} item ${item.key}: ${cause}`)
    await tell(context, `Intake: could not ${what} on ${nameOf(context, item)}: ${cause}`)
    return cause
  }
}

/** Give a notice about `record` unless it is the one last given, and remember it in the record. */
async function noticeOnce(
  context: IntakeContext,
  record: IntakeRecord,
  text: string,
): Promise<IntakeRecord> {
  if (record.noticed === text) {
    return record
  }
  const noticed = { ...record, noticed: text }
  await saveIntakeRecord(context.root, noticed)
  await tell(context, text)
  return noticed
}

/** When a blocked item is planned again: once what its digest covers differs. */
const RETAKEN_ON_CHANGE =
  "It is taken again once its title, its description or one of its sub-items changes."

/**
 * Record the item as blocked with `cause`, then say so on the item and in the conversation. It is
 * taken again only once its title, its body or its sub-items change.
 */
async function blockItem(
  context: IntakeContext,
  record: IntakeRecord,
  cause: string,
): Promise<IntakeStep> {
  const postable = postableText(context.root, cause)
  await saveIntakeRecord(context.root, { ...itemFields(record), state: "blocked", cause: postable })
  const item = recordItem(record)
  await toldTracker(context, item, "post why it is blocked", (signal) =>
    context.source.comment(
      item,
      `Makina could not plan this item: ${postable}\n\n${RETAKEN_ON_CHANGE}`,
      signal,
    ),
  )
  await tell(
    context,
    `Intake: ${nameOf(context, item)} is blocked: ${postable}. ${RETAKEN_ON_CHANGE}`,
  )
  return { kind: "blocked", item, cause: postable }
}

export type { IntakeContext }
export { blockItem, itemFields, nameOf, noticeOnce, recordItem, tell, toldTracker }
