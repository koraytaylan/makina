/**
 * Reading an item again: one whose reading was interrupted, and one an earlier version authored
 * plans for.
 */
import { branchApproved } from "./intakeApprove.ts"
import { blockItem, type IntakeContext, nameOf, tell } from "./intakeContext.ts"
import { prepareItem } from "./intakeDependencies.ts"
import type { IntakeRecord } from "./intakeRecordShape.ts"
import { MAX_READING_ATTEMPTS, takeItem } from "./intakeTake.ts"
import { itemDigest } from "./intakeText.ts"
import type { IntakeStep } from "./intakeTypes.ts"
import { sourceSelection } from "./sourceSelection.ts"
import type { WorkItem } from "./workSource.ts"

/**
 * Read again an item whose reading was interrupted, while its attempts are under the cap, from the
 * item as the tracker holds it now; an item the tracker no longer admits, or past the cap, is blocked.
 */
async function findItemForRetake(
  context: IntakeContext,
  key: string,
): Promise<WorkItem | undefined> {
  const items = await context.source.items(context.signal, { includeParts: false, only: key })
  const match = items.find((candidate) => candidate.key === key)
  if (match === undefined) {
    return undefined
  }
  if (context.source.withParts !== undefined) {
    return await context.source.withParts(match, context.signal)
  }
  return match
}

async function retakeInterrupted(
  context: IntakeContext,
  record: IntakeRecord,
): Promise<IntakeStep> {
  const item = await findItemForRetake(context, record.key)
  if (item === undefined) {
    return await blockItem(
      context,
      record,
      `its reading was interrupted and it is no longer among the open ${sourceSelection(context.config)}`,
    )
  }
  if (itemDigest(item) === record.digest && record.attempts >= MAX_READING_ATTEMPTS) {
    return await blockItem(
      context,
      record,
      `its reading was interrupted ${record.attempts} times without settling`,
    )
  }
  return await takeItem(context, await prepareItem(context, item), record)
}

/**
 * Read again an item whose record is ready on a branch no reading wrote: an earlier version authored
 * plans for it there. Such a branch is never approved in code. The item is read as the tracker
 * holds it now and the branch is left as it is, for a person to approve or remove; an item the
 * tracker no longer admits is blocked. Answers undefined for a record a reading made ready, and for
 * authored plans already approved, which are the item's plans.
 */
async function retakeAuthored(
  context: IntakeContext,
  record: IntakeRecord,
): Promise<IntakeStep | undefined> {
  const { branch } = record
  if (record.read === true || branch === undefined) {
    return undefined
  }
  if (await branchApproved(context.root, branch)) {
    return undefined
  }
  const item = await findItemForRetake(context, record.key)
  if (item === undefined) {
    return await blockItem(
      context,
      record,
      `plans were authored for it on ${branch}, which is not started, and it is no longer among the open ${sourceSelection(context.config)}`,
    )
  }
  await tell(
    context,
    `Intake: ${nameOf(context, item)} has plans authored for it on ${branch}. An item is read as it is written now, so that branch is not started and is left as it is; the item is read again.`,
  )
  return await takeItem(context, await prepareItem(context, item), record)
}

export { retakeAuthored, retakeInterrupted }
