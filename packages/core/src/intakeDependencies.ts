/** Check a candidate's tracker dependencies before claiming it or asking for comments. */
import { trackerBackoffMs } from "./backoff.ts"
import type { IntakeContext } from "./intakeContext.ts"
import { saveIntakeRecord } from "./intakeRecord.ts"
import type { IntakeRecord } from "./intakeRecordShape.ts"
import { itemDigest, postableText } from "./intakeText.ts"
import { itemQuotationRefusal, readTasks } from "./itemQuotation.ts"
import { assertTrackerDependenciesAcyclic, TrackerCycleError } from "./itemRecordGraph.ts"
import type { WorkItem } from "./workSource.ts"

/** A local refusal stays separate from the listed item, whose digest must remain comparable at a poll. */
interface PreparedItem {
  readonly item: WorkItem
  readonly refusal?: string
  readonly cycleCheck?: NonNullable<IntakeRecord["cycleCheck"]>
}

async function prepareItem(
  context: IntakeContext,
  item: WorkItem,
  previous?: IntakeRecord,
): Promise<PreparedItem> {
  const refusal = item.refusal ?? itemQuotationRefusal(item)
  if (refusal !== undefined) {
    return { item, refusal }
  }
  const { withDependencies } = context.source
  if (withDependencies === undefined) {
    return { item }
  }
  const prior = previous?.cycleCheck
  const checked = await withDependencies(item, context.signal, prior !== undefined)
  context.signal.throwIfAborted()
  try {
    assertTrackerDependenciesAcyclic(readTasks(checked))
  } catch (error) {
    if (!(error instanceof TrackerCycleError)) {
      throw error
    }
    const failures = Math.min(Number.MAX_SAFE_INTEGER, (prior?.failures ?? 0) + 1)
    return {
      item: checked,
      refusal: error.message,
      cycleCheck: { failures, at: Date.now() + trackerBackoffMs(failures) },
    }
  }
  return { item: checked }
}

/** An unchanged block stays put. Only a known cycle gets a bounded dependency-only recheck. */
async function prepareCandidate(
  context: IntakeContext,
  item: WorkItem,
  previous: IntakeRecord | undefined,
): Promise<PreparedItem | undefined> {
  if (
    previous?.state !== "blocked" ||
    context.only !== undefined ||
    previous.digest !== itemDigest(item)
  ) {
    return await prepareItem(context, item, previous)
  }
  const { partsRetry, ...blocked } = previous
  if (blocked.cycleCheck !== undefined && blocked.cycleCheck.at <= Date.now()) {
    const checked = await prepareItem(context, item, previous)
    if (checked.cycleCheck === undefined || checked.refusal === undefined) {
      return checked
    }
    await saveIntakeRecord(context.root, {
      ...blocked,
      cause: postableText(context.root, checked.refusal),
      cycleCheck: checked.cycleCheck,
    })
  } else if (partsRetry !== undefined) {
    await saveIntakeRecord(context.root, blocked)
  }
}

export type { PreparedItem }
export { prepareCandidate, prepareItem }
