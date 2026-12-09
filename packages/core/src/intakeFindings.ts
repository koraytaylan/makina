/**
 * What an item's readers found, told where the work was asked for: one comment on each sub-item
 * whose reader found something and one on the item, each posted at most once.
 */
import { type ItemFindings, partComment, readComment } from "./intakeComments.ts"
import { commentedOnTracker, type IntakeContext } from "./intakeContext.ts"
import { saveIntakeRecord } from "./intakeRecord.ts"
import { type IntakeRecord, withNoted } from "./intakeRecordShape.ts"
import type { ItemReadingOutcome } from "./itemReadingTypes.ts"
import { forEachSequentially } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import type { WorkItem } from "./workSource.ts"

/**
 * Post one reading comment on `target`, at most once: the record keeps the digest of the target's
 * key and the text before the comment is posted, so a step that runs again never posts it twice,
 * and a comment the tracker refused is lost. Answers the record as saved.
 */
async function postReadingComment(
  context: IntakeContext,
  record: IntakeRecord,
  target: WorkItem,
  text: string,
): Promise<IntakeRecord> {
  const digest = sha256Hex(`${target.key}\n${text}`)
  if (record.noted?.includes(digest) === true) {
    return record
  }
  const noted = withNoted(record, digest)
  await saveIntakeRecord(context.root, noted)
  return await commentedOnTracker(context, noted, { target, what: "post what it needs", text })
}

/** The sub-item or the item `key` names, as a comment's target: its title is only for a notice. */
function targetOf(item: WorkItem, key: string): WorkItem {
  const part = item.parts?.find((candidate) => candidate.key === key)
  return { key, title: part?.title ?? item.title, body: "", url: part?.url ?? item.url }
}

/**
 * Post what the readers found: one comment on each sub-item that says what it needs, then the
 * item's own, which holds the one task of an item without sub-items. A comment the tracker refuses
 * is noticed and never blocks the item. Answers the record as saved.
 */
async function postFindings(
  context: IntakeContext,
  record: IntakeRecord,
  ready: Extract<ItemReadingOutcome, { kind: "ready" }>,
  item: WorkItem,
): Promise<IntakeRecord> {
  const { root } = context
  const { reading } = ready
  const parts = reading.tasks.filter((task) => task.key !== item.key)
  const own = reading.tasks.find((task) => task.key === item.key)
  let current = record
  await forEachSequentially(parts, async (task) => {
    const text = partComment(root, task)
    if (text !== undefined) {
      current = await postReadingComment(context, current, targetOf(item, task.key), text)
    }
  })
  const findings: ItemFindings = {
    baseline: reading.baseline,
    checks: reading.checks,
    notes: reading.notes,
    parts: parts.length,
    plan: ready.plan,
    branch: ready.branch,
    automatic: context.automatic,
    ...(own !== undefined && { task: own }),
  }
  return await postReadingComment(context, current, item, readComment(root, findings))
}

export { postFindings }
