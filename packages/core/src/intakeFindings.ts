/**
 * What an item's readers found, told where the work was asked for: one comment on each sub-item
 * the reading left out, one on each sub-item whose reader found something, and one on the item,
 * each posted at most once.
 */

import {
  type ItemFindings,
  type LeftOutStanding,
  leftOutComment,
  noneWorkedBlock,
  partComment,
  readComment,
} from "./intakeComments.ts"
import { blockItem, commentedOnce, type IntakeContext } from "./intakeContext.ts"
import type { IntakeRecord } from "./intakeRecordShape.ts"
import type { IntakeStep } from "./intakeTypes.ts"
import type { ItemReadingOutcome, LeftOut } from "./itemReadingTypes.ts"
import { forEachSequentially } from "./sequential.ts"
import type { WorkItem } from "./workSource.ts"

/** The sub-item or the item `key` names, as a comment's target: its title is only for a notice. */
function targetOf(item: WorkItem, key: string): WorkItem {
  const part = item.parts?.find((candidate) => candidate.key === key)
  return { key, title: part?.title ?? item.title, body: "", url: part?.url ?? item.url }
}

/**
 * Post, once on each, why the sub-items in `left` are left out of the work on `item`, worded by
 * where they stand in it. A comment the tracker refuses is noticed and never blocks the item.
 * Answers the record as saved.
 */
async function postLeftOut(
  context: IntakeContext,
  record: IntakeRecord,
  item: WorkItem,
  left: { readonly entries: readonly LeftOut[]; readonly standing: LeftOutStanding },
): Promise<IntakeRecord> {
  let current = record
  await forEachSequentially(left.entries, async ({ key, reason }) => {
    current = await commentedOnce(context, current, {
      target: targetOf(item, key),
      what: "post that it is left out",
      text: leftOutComment(context.root, item.key, reason, left.standing),
    })
  })
  return current
}

/**
 * Post what the readers found: one comment on each sub-item left out, one on each worked sub-item
 * that says what it needs, then the item's own, which holds the one task of an item without
 * sub-items. A comment the tracker refuses is noticed and never blocks the item. Answers the record
 * as saved.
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
  let current = await postLeftOut(context, record, item, {
    entries: reading.left,
    standing: "rest",
  })
  await forEachSequentially(parts, async (task) => {
    const text = partComment(root, task)
    if (text !== undefined) {
      current = await commentedOnce(context, current, {
        target: targetOf(item, task.key),
        what: "post what it needs",
        text,
      })
    }
  })
  const findings: ItemFindings = {
    baseline: reading.baseline,
    checks: reading.checks,
    notes: reading.notes,
    parts: parts.length,
    left: reading.left.map((left) => left.key),
    plan: ready.plan,
    branch: ready.branch,
    automatic: context.automatic,
    ...(own !== undefined && { task: own }),
  }
  return await commentedOnce(context, current, {
    target: item,
    what: "post what it needs",
    text: readComment(root, findings),
  })
}

/**
 * Block the item a reading declined. A reading that declined every sub-item says each one's reason
 * as a comment on it, once, and the item is blocked with the host's own cause; a reading that
 * declined the item whole blocks it with the reader's words.
 */
async function blockDeclined(
  context: IntakeContext,
  record: IntakeRecord,
  item: WorkItem,
  declined: Extract<ItemReadingOutcome, { kind: "declined" }>,
): Promise<IntakeStep> {
  const entries = declined.left ?? []
  if (entries.length === 0) {
    // The cause of a reading that made no branch may be a reader's own words.
    return await blockItem(context, record, declined.cause, "role")
  }
  let standing: LeftOutStanding = "none"
  if (entries.length === 1) {
    standing = "only"
  }
  const posted = await postLeftOut(context, record, item, { entries, standing })
  return await blockItem(context, posted, noneWorkedBlock(entries.length))
}

export { blockDeclined, postFindings }
