/**
 * The approval of an item's planning branch: seen approved by a person, approved in code under
 * `source.approve = "automatic"` through the functions `/makina-approve` uses, or left to a person.
 */
import { startApprovalControl } from "./approvalControl.ts"
import { trackerBackoffMs } from "./backoff.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { approvedComment } from "./intakeComments.ts"
import {
  blockItem,
  commentedOnTracker,
  type IntakeContext,
  itemFields,
  nameOf,
  noticeOnce,
  recordItem,
  tell,
} from "./intakeContext.ts"
import { saveIntakeRecord } from "./intakeRecord.ts"
import {
  type IntakeRecord,
  type IntakeRetry,
  MAX_INTAKE_CAUSE_CHARACTERS,
} from "./intakeRecordShape.ts"
import { awaitingNotice, postableText } from "./intakeText.ts"
import type { IntakeStep } from "./intakeTypes.ts"
import { approvePlanningBatches, selectApprovalBatches } from "./planningApproval.ts"
import { listPlanningRecords } from "./planningRecords.ts"
import type { PlanningRecord } from "./planningTypes.ts"

/** The planning record of `branch`, or undefined when the branch no longer exists. */
async function planningRecordOf(root: string, branch: string): Promise<PlanningRecord | undefined> {
  return (await listPlanningRecords(root)).find((record) => record.branch === branch)
}

/** Whether `branch` still exists and was approved, by a person or in code. */
async function branchApproved(root: string, branch: string): Promise<boolean> {
  return (await planningRecordOf(root, branch))?.approvedOid !== undefined
}

/** The plans an approved batch published. */
function publishedPlans(batch: PlanningRecord): string[] {
  return batch.plans.map((plan) => plan.slug)
}

function awaitingRetry(
  record: IntakeRecord,
  branch: string,
  cause: string,
): Extract<IntakeStep, { kind: "awaiting-approval" }> {
  return { kind: "awaiting-approval", item: recordItem(record), branch, cause }
}

/** Record the plans the approved `branch` published, then tell the item and the conversation. */
async function recordApproval(
  context: IntakeContext,
  record: IntakeRecord,
  approval: { readonly branch: string; readonly plans: string[] },
): Promise<IntakeStep> {
  const { branch, plans } = approval
  const approved: IntakeRecord = { ...itemFields(record), state: "approved", branch, plans }
  await saveIntakeRecord(context.root, approved)
  const item = recordItem(record)
  await commentedOnTracker(context, approved, {
    target: item,
    what: "post its approval",
    text: approvedComment(branch, plans),
  })
  await tell(context, `Intake: ${nameOf(context, item)} is approved as ${plans.join(", ")}.`)
  return { kind: "planned", item, branch, plans }
}

/**
 * Approve exactly the item's own branch, as `/makina-approve <branch>` does: selected by its name,
 * registered with the kill switch, and landed by the shared approval. Resolves with the plans it published.
 * @throws {Error} The approval's refusal, or the stop that aborted it.
 */
async function approveBranch(context: IntakeContext, branch: string): Promise<string[]> {
  const { root, log, signal } = context
  const batches = selectApprovalBatches(await listPlanningRecords(root), branch)
  const control = await startApprovalControl(root, signal, branch, {
    onCleanupFailure: (step, error) =>
      log(`intake approval cleanup failed (${step}): ${errorMessage(error)}`),
  })
  let report: string
  try {
    report = await approvePlanningBatches(root, batches, { log, signal: control.signal })
  } finally {
    await control.dispose()
  }
  log(`intake approval finished: ${report}`)
  return batches.flatMap(publishedPlans)
}

/**
 * Approve the ready item's branch in code. A refusal is not a block: the record stays ready, its
 * cause is noticed once, and a person may fix the cause or approve by hand.
 */
async function approveInCode(
  context: IntakeContext,
  record: IntakeRecord,
  branch: string,
): Promise<IntakeStep> {
  let plans: string[]
  try {
    plans = await approveBranch(context, branch)
  } catch (error) {
    context.signal.throwIfAborted()
    const cause = excerpt(
      postableText(context.root, errorMessage(error)),
      MAX_INTAKE_CAUSE_CHARACTERS,
    )
    const failures = Math.min(Number.MAX_SAFE_INTEGER, (record.approvalRetry?.failures ?? 0) + 1)
    const approvalRetry = { at: Date.now() + trackerBackoffMs(failures), failures, cause }
    await noticeOnce(context, record, awaitingNotice(nameOf(context, record), branch, cause), {
      approvalRetry,
    })
    return awaitingRetry(record, branch, cause)
  }
  return await recordApproval(context, record, { branch, plans })
}

/** Only ready readings may wait for automatic approval; legacy authored branches are rerouted. */
function approvalBackoff(context: IntakeContext, record: IntakeRecord): IntakeRetry | undefined {
  const { approvalRetry: retry } = record
  if (
    context.automatic &&
    context.skipInProgress &&
    record.read === true &&
    retry &&
    retry.at > Date.now()
  ) {
    return retry
  }
}

async function awaitPerson(
  context: IntakeContext,
  record: IntakeRecord,
  branch: string,
): Promise<Extract<IntakeStep, { kind: "awaiting-approval" }>> {
  const item = recordItem(record)
  const { approvalRetry: _retry, ...manual } = record
  await noticeOnce(context, manual, awaitingNotice(nameOf(context, item), branch))
  return { kind: "awaiting-approval", item, branch }
}

/** Share one scan across waiting items. Continue actionable items with fresh planning records. */
function approvalWaitScan(context: IntakeContext) {
  let byBranch: Map<string, PlanningRecord> | undefined
  return async (record: IntakeRecord) => {
    const { branch } = record
    const retry = approvalBackoff(context, record)
    const manual = !context.automatic && context.skipInProgress && record.read === true
    if (branch !== undefined && (retry !== undefined || manual)) {
      // Preserve the fresh lookup's first match when a legacy directory names the same branch.
      byBranch ??= new Map(
        (await listPlanningRecords(context.root))
          .toReversed()
          .map((batch) => [batch.branch, batch]),
      )
      const observed = byBranch.get(branch)
      if (
        observed !== undefined &&
        observed.approvedOid === undefined &&
        (retry === undefined || retry.at > Date.now())
      ) {
        if (retry === undefined) {
          return await awaitPerson(context, record, branch)
        }
        return awaitingRetry(record, branch, retry.cause)
      }
    }
    // A continuation can change the planning records even when it yields to later items.
    byBranch = undefined
  }
}

/**
 * Go on with an item whose planning branch is ready: record an approval already made, approve it in
 * code when the settings say so, or leave it to a person. A branch gone without an approval blocks
 * the item.
 */
async function continueReady(context: IntakeContext, record: IntakeRecord): Promise<IntakeStep> {
  const { branch } = record
  if (branch === undefined) {
    throw new Error(`intake record of item ${record.key} is ready but names no planning branch`)
  }
  const planning = await planningRecordOf(context.root, branch)
  if (planning === undefined) {
    return await blockItem(
      context,
      record,
      `the branch ${branch} it was read into no longer exists and was never approved`,
    )
  }
  if (planning.approvedOid !== undefined) {
    return await recordApproval(context, record, { branch, plans: publishedPlans(planning) })
  }
  if (context.automatic) {
    const retry = approvalBackoff(context, record)
    if (retry !== undefined) {
      return awaitingRetry(record, branch, retry.cause)
    }
    return await approveInCode(context, record, branch)
  }
  return await awaitPerson(context, record, branch)
}

export { approvalWaitScan, branchApproved, continueReady }
